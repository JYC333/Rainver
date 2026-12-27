import { ProjectPrivateChats } from "../../personal_assistant/PrivateDirectory"
import { useNoteDock } from '../../../components/editor/NoteDock'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type React from 'react'
import { useSidecarTransfer } from '../../conversation/SidecarTransfer'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, Check, ChevronDown, ChevronUp, FileCode2, Maximize2, MessageSquare, PanelRightClose, Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { CONVERSATION_MAX_FILE_SNAPSHOT_BYTES } from '@rainver/protocol'
import { projectsApi, roomsApi } from '../../../api/client'
import { errMsg } from '../../../lib/utils'
import { isConversationAccessRefusal } from '../../../lib/conversationPageCache'
import { useAppTranslation } from '../../../i18n'
import { formatBytes } from '../../../i18n/format'
import { SpaceLink as Link } from '../../../core/spaceNav'
import type { ConversationExecutionSummary, ProjectRoomSummary, Room, RoomConversation as RoomConversationRecord } from '../../../types/api'
import { Button } from '../../../components/ui/button'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../../../components/ui/popover'
import { DialogClose } from '../../../components/ui/dialog'
import { conversationAudienceLabel, roomVisibilityLabel } from '../../agent_groups/audience'
import { SidecarNavigator, sidecarRoomName, type SidecarTab } from './SidecarNavigator'
import { PROJECT_CHAT_OPEN_EVENT, type ProjectChatOpenDetail } from './projectChatOpen'
import { sortRoomConversations, useRoomConversationRefresh, type RoomConversationRefresh } from '../../conversation/useRoomConversationRefresh'
import { Skeleton } from '../../../components/ui/skeleton'
import { useProjectFolderConversation, type CurrentFileAttachment } from '../ProjectFolderConversationContext'
import { AttentionInSight } from '../../agent_work/AgentAttentionProvider'

/**
 * Talking to the Project's Agent without leaving what you are looking at.
 * The sidecar carries the current focus — see `focusRefsFor`.
 *
 * It opens on the Project's **mainline** Room — the one every Project member
 * belongs to — unless the viewer chose another of their Rooms here (the Rooms
 * tab), which is remembered per Project. Nothing else switches the Room under
 * them: a stored Room they can no longer read falls back to the mainline.
 * It renders the Room's
 * own conversation, not a private one: a teammate opening the full Room sees
 * what was said here. The rich Room surface (run progress,
 * action previews, roster, invitations) stays on that page; this is the daily
 * exchange, and putting the whole apparatus in a side panel would make it a
 * worse Room rather than a better sidecar.
 */

import { useMobileBreakpoint, useMobileConversation } from '../../conversation/mobile/useMobileConversation'
import { MobileConversationNavigation, MobileConversationBack } from '../../conversation/mobile/MobileConversationNavigation'

import { useConversationOverlay } from '../../conversation/mobile/useConversationOverlay'

const STORAGE_PREFIX = 'project.sidecar'

// The conversation stack (composer editor, message rendering, highlighting)
// is the heaviest part of the Project shell. A static import made every
// Project page wait for it before its first paint. The panel shows a skeleton
// until its Room reads resolve anyway, so the module loads in parallel with
// them. It is held in state rather than behind <Suspense>: React throttles
// every Suspense reveal for 300 ms after any fallback commits, so a fallback
// here would also hold back the Project page beside the panel.
type SidecarConversation = typeof import('./ProjectSidecarConversation').default
let loadedConversation: SidecarConversation | null = null
let conversationLoad: Promise<SidecarConversation> | null = null
function loadConversation(): Promise<SidecarConversation> {
  conversationLoad ??= import('./ProjectSidecarConversation').then(module => (loadedConversation = module.default))
  // A failed chunk can be retried on the next open.
  conversationLoad.catch(() => { conversationLoad = null })
  return conversationLoad
}
/** Where the panel, the Project navigation and a readable page fit side by side. */
const NARROW = '(max-width: 1279px)'
const subscribeNarrow = (changed: () => void) => {
  const media = window.matchMedia?.(NARROW)
  media?.addEventListener?.('change', changed)
  return () => media?.removeEventListener?.('change', changed)
}
const isNarrow = () => window.matchMedia?.(NARROW).matches ?? false
// On a wide screen the panel opens beside the page by default, so start the load
// with this module rather than after the layout's first commit: it then
// overlaps React's reveal of the Project page instead of following it.
if (typeof window !== 'undefined' && !isNarrow()) {
  void loadConversation().catch(() => { /* retried when the panel opens */ })
}

function readStored(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
/** What this person last chose for this Project; null while they have not, and the width decides. */
function storedChoice(key: string): boolean | null {
  const stored = readStored(key)
  return stored === null ? null : stored === 'true'
}
/** Width bounds, in px: narrower than this the composer wraps into uselessness, wider it eats the page. */
const MIN_WIDTH = 288
const MAX_WIDTH = 640
const DEFAULT_WIDTH = 352
const WIDTH_KEY = `${STORAGE_PREFIX}.width`
/** What the page keeps beside the panel, in px: the panel gives way before the text beside it does. */
const MIN_CONTENT_WIDTH = 420
/** The widest the panel may be in a row this wide. An unmeasured row (0) limits nothing. */
const widestIn = (row: number) => row > 0 ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, row - MIN_CONTENT_WIDTH)) : MAX_WIDTH

function storedWidth(): number {
  const value = Number(readStored(WIDTH_KEY))
  return Number.isFinite(value) && value >= MIN_WIDTH && value <= MAX_WIDTH ? value : DEFAULT_WIDTH
}

function writeStored(key: string, value: string): void {
  try { localStorage.setItem(key, value) } catch { /* private mode */ }
}

/**
 * The panel's new-conversation draft in a Room: one at a time, kept for the
 * browser tab (like its text) so a reload or a look at another conversation
 * comes back to the same draft. Once a draft has become its conversation the
 * next new thread is a new draft, with its own text and setup.
 */
const draftKey = (roomId: string) => `${STORAGE_PREFIX}.room.${roomId}.draft`
function storedDraft(roomId: string): string {
  try {
    const stored = sessionStorage.getItem(draftKey(roomId))
    if (stored) return stored
  } catch { /* private mode */ }
  return nextDraft(roomId)
}
function nextDraft(roomId: string): string {
  const id = crypto.randomUUID()
  try { sessionStorage.setItem(draftKey(roomId), id) } catch { /* private mode */ }
  return id
}

/**
 * An Agent handed over by `openProjectChat`, bound to what that handoff
 * opened: one conversation, or one draft (and the conversation that draft's
 * own setup makes of it). Any other conversation or draft shown in the panel
 * takes no recipient from it.
 */
interface SidecarRecipient {
  projectId: string
  roomId: string
  agentId: string
  conversationId: string | null
  draftId: string | null
}

/**
 * What the person is looking at, from the route alone.
 *
 * A Task page focuses that Task; anywhere else focuses nothing, because the
 * Room is already bound to the Project and saying so again adds no
 * information. It is a hint the server states in the turn, never a filter —
 * the Agent's retrieval keeps its Project scope either way.
 */
export function focusRefsFor(pathname: string): Array<{ type: 'task'; id: string }> {
  const task = /\/tasks\/([^/?#]+)/.exec(pathname)
  return task?.[1] ? [{ type: 'task', id: task[1] }] : []
}

export default function ProjectChatSidecar({ attention }: { attention?: React.ReactNode }) {
  const { t } = useAppTranslation()
  const { projectId = '', spaceId } = useParams()
  const requestScope = useMemo(() => ({ spaceId }), [spaceId])
  const transfer = useSidecarTransfer()
  const navigate = useNavigate()
  const [expanding, setExpanding] = useState(false)
  const { pathname, search } = useLocation()
  // The Rooms Area is already a Room, usually this one. Do not show two live
  // views of the same conversation side by side.
  const dock = useNoteDock()
  const notes = /\/projects\/[^/]+\/notes(?:\/|$)/.test(pathname) ? dock : null
  const onRoomsArea = /\/rooms(\/|$)/.test(pathname)
  const onFilesArea = /\/files(\/|$)/.test(pathname)
  // Materials and its Folders have a sidebar of their own; a chat nobody asked for would be a third column.
  const besideMaterials = onFilesArea || /\/projects\/[^/]+\/sources(\/|$)/.test(pathname)

  const openKey = `${STORAGE_PREFIX}.${projectId}.open`
  const roomKey = `${STORAGE_PREFIX}.${projectId}.room`
  const conversationKey = (roomId: string) => `${STORAGE_PREFIX}.room.${roomId}.conversation`
  // This person's choice for this Project wins. Without one, the panel follows the
  // width: there on a wide screen, where it sits *beside* the page, and waiting
  // behind its button from `lg` to 1279px, where it would squeeze the page. Beside
  // Materials, which brings its own sidebar, it waits behind the button at any width. Below
  // `lg` it overlays the page: an overlay that opens itself on a phone covers the
  // overview someone came for, so it always starts closed there. Only a choice is
  // stored, never the default, so a narrow window does not decide for a wide one.
  const mobileChat = useConversationOverlay('projectChat')
  // Per Project: whether you want the Agent alongside one Project says nothing
  // about whether you want it alongside another.
  const [chosen, setChosen] = useState(() => ({ key: openKey, value: storedChoice(openKey) }))
  if (chosen.key !== openKey) setChosen({ key: openKey, value: storedChoice(openKey) })
  const choice = chosen.key === openKey ? chosen.value : storedChoice(openKey)
  const setChoice = (value: boolean) => setChosen({ key: openKey, value })
  const mobile = useMobileBreakpoint()
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow, () => false)
  const desktopOpen = choice ?? !(narrow || besideMaterials)
  // The page (pathname) on which a phone chat the person opened was carried
  // beside the page by widening. Narrowed again on that page, the chat is
  // still the one they opened: it stays open, without a history entry, and
  // closes in place. Closing it at either width, or leaving the page, ends it.
  const [carried, setCarried] = useState<string | null>(null)
  const carriedOpen = carried === pathname
  // A phone chat being widened is still open in its overlay until the effect below hands it
  // over; counting it as closed for that render would remount the conversation.
  const open = mobile ? mobileChat.open || carriedOpen : notes ? notes.panel === 'chat' : desktopOpen || mobileChat.open
  const chooseOpen = (value: boolean) => { setChoice(value); writeStored(openKey, String(value)) }
  // A panel the width or Materials put away, rather than the person, is only hidden: what is half-typed,
  // attached or being read in it is still there when the window widens or they open it again.
  const [shown, setShown] = useState({ open, mobile, narrow, besideMaterials, parked: false })
  if (shown.open !== open || shown.mobile !== mobile || shown.narrow !== narrow || shown.besideMaterials !== besideMaterials) {
    const putAway = shown.mobile !== mobile || shown.narrow !== narrow || shown.besideMaterials !== besideMaterials
    setShown({ open, mobile, narrow, besideMaterials, parked: !open && (shown.parked || (shown.open && putAway)) })
  }
  const parked = !open && shown.parked
  /** Whether the panel is mounted, on screen or put away. */
  const present = open || parked
  const setOpen = (value: boolean) => {
    if (!value) setCarried(null)
    if (notes) notes.show(value ? 'chat' : null)
    if (!mobile && notes) return
    if (!mobile) chooseOpen(value)
    else if (value) mobileChat.show()
    else if (mobileChat.open) mobileChat.close()
  }
  useEffect(() => { if (carried && carried !== pathname) setCarried(null) }, [carried, pathname])
  // Widened past the phone breakpoint while the phone chat is open: the panel
  // carries on beside the page and the overlay's `?projectChat=1` entry goes,
  // together with the phone conversation drawer's `?conversationDrawer=1` if
  // it was open over it (the drawer unmounts with the phone layout, so it
  // cannot close its own). No overlay entry is left for Back or Forward to land on.
  // A carried chat has no entry of its own, but a drawer opened over it does.
  // The drawer exists only in the phone layout, so a wide screen that reaches
  // a drawer entry any other way (Forward, a link) closes it too.
  const drawerOpen = new URLSearchParams(search).get('conversationDrawer') === '1'
  useEffect(() => {
    if (mobile) return
    if (mobileChat.open) {
      if (notes) notes.show('chat')
      // Open because they opened it, but a resize is not a choice to remember.
      else setChoice(true)
      setCarried(pathname)
      mobileChat.close(undefined, { with: ['conversationDrawer'] })
    } else if (drawerOpen) mobileChat.close(undefined, { with: ['conversationDrawer'] })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mobile, mobileChat.open, openKey, drawerOpen])
  // Remembered per browser, not per Project: how wide you like the panel is
  // about your screen, not about the work.
  useMobileConversation(open && !onRoomsArea)
  const [preferredWidth, setPreferredWidth] = useState(storedWidth)
  const asideRef = useRef<HTMLElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  // The row the panel shares with the page. The width someone chose stays chosen: in a row too
  // narrow for it the panel is only drawn narrower, and is itself again once there is room.
  const [row, setRow] = useState(0)
  useLayoutEffect(() => {
    const parent = asideRef.current?.parentElement?.closest<HTMLElement>('[data-project-row]')
    if (!parent || typeof ResizeObserver === 'undefined') return
    const measure = () => setRow(parent.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [present, onRoomsArea])
  const maxWidth = widestIn(row)
  const width = Math.min(preferredWidth, maxWidth)
  // A drag outlives the render it began in, so it compares with what is drawn now.
  const drawn = useRef(width)
  useLayoutEffect(() => { drawn.current = width }, [width])
  const resize = useCallback((value: number) => {
    const next = Math.round(Math.min(maxWidth, Math.max(MIN_WIDTH, value)))
    // Pushed against the limit of a narrow row: nothing moved, so the wider choice stands.
    if (next === drawn.current) return
    setPreferredWidth(next)
    writeStored(WIDTH_KEY, String(next))
  }, [maxWidth])
  // Put away while it held the focus: the button that brings it back takes it.
  useLayoutEffect(() => {
    if (parked && asideRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true })
  }, [parked])
  // The panel must never lengthen the page. The app's scroll container is the
  // shell's <main>, which sits under a header of unknown height, so the only
  // honest way to give the panel a bounded height is to measure that
  // container and stick the panel to its top; the message list then scrolls
  // inside it. Measured, not assumed, and re-measured as the window changes.
  const [height, setHeight] = useState<number | null>(null)
  useEffect(() => {
    const scroller = asideRef.current?.closest('main')
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const measure = () => setHeight(scroller.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [present, onRoomsArea])

  const startResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = width
    const move = (moveEvent: PointerEvent) => {
      // The handle is on the panel's left edge, so dragging left widens it.
      resize(startWidth + (startX - moveEvent.clientX))
    }
    const stop = () => {
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', stop)
    }
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', stop)
  }, [width, resize])
  const [room, setRoom] = useState<Room | null>(null)
  // The Room the viewer chose in the Rooms tab; null is the mainline.
  const [chosenRoomId, setChosenRoomId] = useState<string | null>(() => readStored(roomKey))
  // What a caller asked to open (`openProjectChat`): consumed once by a read of
  // the Room it names, in the Project it was asked in. A read that fails, or
  // the fallback to the mainline after that Room is refused, drops it.
  const pendingOpen = useRef<{ projectId: string; roomId: string; conversationId: string | null; agentId: string | null } | null>(null)
  // The panel's Room read generation. Every read and every handoff takes the
  // next one, so a handoff at once makes every read already out an old one:
  // whatever such a read answers — the Room, a refusal, the fallback to the
  // mainline — changes nothing, and above all neither takes up nor drops the
  // handoff made after it. Only the read started after a handoff decides it.
  const readGeneration = useRef(0)
  // The generation of the read that last finished deciding what the panel
  // shows. What anything else reports — the list poll, the open
  // conversation's own read — counts only while it equals `readGeneration`
  // and the report was asked for under it: see `isCurrentRead`.
  const settledGeneration = useRef(0)
  /**
   * Whether a report asked for under generation `asked` still speaks for
   * what the panel shows: no handoff and no read of the panel since, and none
   * under way. Anything else is an old report: a read under way, or the one a
   * handoff started, decides instead — whatever the old report says (a list,
   * a refusal, same Room or another), it neither moves the panel, nor clears
   * the remembered conversation, nor takes up or drops a handoff.
   */
  const isCurrentRead = useCallback((asked: number | null) => asked !== null && asked === readGeneration.current && settledGeneration.current === asked, [])
  const [roomOtherMembers, setRoomOtherMembers] = useState<string[]>([])
  const [navigatorOpen, setNavigatorOpen] = useState(false)
  // Bumped by `openProjectChat` naming the Room already shown: its roster or
  // conversations may just have changed (a plugin setup added an Agent), and
  // an unchanged Room id alone would not read them again.
  const [reloadToken, setReloadToken] = useState(0)
  const [navigatorTab, setNavigatorTab] = useState<SidecarTab>('conversations')
  const [rooms, setRooms] = useState<ProjectRoomSummary[] | null>(null)
  // Bumped when a refusal drops the Room list, so an open navigator reads it again.
  const [roomsRevision, setRoomsRevision] = useState(0)
  const [roomsFailure, setRoomsFailure] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [conversations, setConversations] = useState<RoomConversationRecord[]>([])
  const [sessionId, setSessionId] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [ProjectSidecarConversation, setConversationComponent] = useState<SidecarConversation | null>(() => loadedConversation)
  const [recipient, setRecipient] = useState<SidecarRecipient | null>(null)
  // The Room's new-conversation draft; `became` is the conversation its own setup made.
  const [draft, setDraft] = useState<{ roomId: string; id: string; became: string | null } | null>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const [executionReady, setExecutionReady] = useState(false)
  const [executionSummary, setExecutionSummary] = useState<ConversationExecutionSummary | null>(null)
  const { setConversationFolderIds, currentFileAttachment } = useProjectFolderConversation()
  const [currentFileIncluded, setCurrentFileIncluded] = useState(true)

  useEffect(() => {
    setCurrentFileIncluded(true)
  }, [currentFileAttachment?.sourceKey])

  const conversationFolderIds = useMemo(() => {
    if (executionSummary?.state !== 'initialized') return null
    const ids: string[] = []
    if (executionSummary.primary?.kind === 'location') ids.push(executionSummary.primary.project_folder_id)
    ids.push(...executionSummary.attachments
      .filter(attachment => attachment.status === 'active')
      .map(attachment => attachment.project_folder_id))
    return Array.from(new Set(ids))
  }, [executionSummary])

  useEffect(() => {
    setConversationFolderIds(conversationFolderIds)
  }, [conversationFolderIds, setConversationFolderIds])

  useEffect(() => { setChosenRoomId(readStored(roomKey)) }, [roomKey])

  // A setup elsewhere (a plugin page) may open the panel on a Room it just
  // authorized. It names the Room; the panel still reads it as the viewer.
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<ProjectChatOpenDetail>).detail
      if (!detail || detail.projectId !== projectId) return
      // The recipient is bound once the read this starts knows what it opened.
      readGeneration.current += 1
      pendingOpen.current = { projectId: detail.projectId, roomId: detail.roomId, conversationId: detail.conversationId ?? null, agentId: detail.recipientAgentId ?? null }
      setRecipient(null)
      writeStored(roomKey, detail.roomId)
      setChosenRoomId(detail.roomId)
      setReloadToken(value => value + 1)
      setNavigatorOpen(false)
      if (notes) notes.show('chat')
      if (mobile) mobileChat.show()
      else if (!notes) chooseOpen(true)
    }
    window.addEventListener(PROJECT_CHAT_OPEN_EVENT, listener)
    return () => window.removeEventListener(PROJECT_CHAT_OPEN_EVENT, listener)
  }, [projectId, openKey, roomKey, mobile, mobileChat, notes])

  // The Rooms tab's list, read when the navigator opens on it.
  useEffect(() => {
    if (!projectId || !present || onRoomsArea || !navigatorOpen) return
    let active = true
    setRoomsFailure(null)
    projectsApi.rooms(projectId, { limit: 100 }, requestScope).then(page => {
      if (active) setRooms(page.items)
    }, error => {
      if (active) setRoomsFailure(errMsg(error))
    })
    return () => { active = false }
  }, [projectId, requestScope, present, onRoomsArea, navigatorOpen, roomsRevision])

  /**
   * Set by a refusal until the reload it started has settled. Meanwhile a list
   * the poll asked for under the lost access is not shown, and a second report
   * of the same loss (the conversation and the list poll both see it) starts no
   * second reload.
   */
  const refusalReload = useRef(false)
  useEffect(() => {
    if (!projectId || !present || onRoomsArea) return
    let active = true
    const generation = ++readGeneration.current
    /** The handoff this read answers for: the one made before it started, if any. */
    const handoff = pendingOpen.current
    /** Still the panel's newest read: neither left (`active`) nor overtaken by a later handoff. */
    const live = () => active && generation === readGeneration.current
    const dropHandoff = () => { if (pendingOpen.current === handoff) pendingOpen.current = null }
    /**
     * This read established that `roomId` (null: the whole Project) is refused
     * to the viewer. A recipient bound there goes with it, so getting access
     * back — the person choosing that Room again — brings nothing of the old
     * handoff back; only a new handoff hands one over.
     */
    const forgetRefused = (roomId: string | null) => {
      setRecipient(bound => bound?.projectId === projectId && (roomId === null || bound.roomId === roomId) ? null : bound)
    }
    /** A refused chosen Room hands the panel to the mainline: the next read is that one's. */
    let superseded = false
    /**
     * The Room shown here was refused. Nothing read under the earlier access
     * stays: its name, members, the Room list and the conversations go, and
     * without a Room the list poll stops — also when the read that follows
     * fails for another reason.
     */
    const dropRefusedRoom = () => {
      setRoom(null)
      setRoomOtherMembers([])
      // A refusal's reload already dropped the Room list and asked for it again.
      if (!refusalReload.current) {
        setRooms(null)
        setRoomsRevision(value => value + 1)
      }
      setConversations([])
      setSessionId('')
    }
    const leaveChosenRoom = () => {
      dropRefusedRoom()
      if (chosenRoomId) forgetRefused(chosenRoomId)
      // What a handoff named was refused: the mainline it falls back to takes nothing from it.
      dropHandoff()
      writeStored(roomKey, '')
      setChosenRoomId(null)
      superseded = true
    }
    loadConversation().then(component => { if (active) setConversationComponent(() => component) }, error => {
      if (!active) return
      setFailure(errMsg(error))
      toast.error(errMsg(error))
    })
    setLoading(true)
    setExecutionReady(false)
    setExecutionSummary(null)
    void (async () => {
      let projectRefused = false
      /** The Room whose conversations this read asked for. */
      let reading: string | null = null
      try {
        setFailure(null)
        const mainline = await projectsApi.mainlineRoom(projectId, requestScope).catch(error => {
          // The Project's own Room refused: the Project, not a chosen Room, is
          // out of reach, so the choice is kept and nothing is read again.
          if (isConversationAccessRefusal(error)) projectRefused = true
          throw error
        })
        if (!live()) return
        // Opening the Project enrols the viewer in its mainline if they were
        // not yet; the server does that, so a member who joined the Project
        // after the Room was started is not looking at an empty panel.
        let current: Room = mainline.room
        let otherMembers: string[] = []
        if (chosenRoomId && chosenRoomId !== mainline.room.id) {
          // A chosen Room is read as the viewer; one they left, or that was
          // archived, falls back to the mainline rather than failing. Only a
          // refusal says that. A failed connection or a 5xx says nothing about
          // the Room, so the choice is kept and the failure is reported:
          // falling back would forget the Room, and show the mainline to
          // somebody about to write into the one they chose.
          const detail = await roomsApi.get(chosenRoomId, requestScope).catch(error => {
            if (isConversationAccessRefusal(error)) return null
            throw error
          })
          if (!live()) return
          if (!detail || detail.room.project_id !== projectId) {
            // Forgotten here as well as in storage: a reload that still named
            // it would ask for it again, and a failed connection on that read
            // would take the mainline away from the panel.
            leaveChosenRoom()
            return
          }
          current = detail.room
          otherMembers = detail.other_member_names ?? []
        }
        setRoom(current)
        setDraft(existing => existing?.roomId === current.id ? existing : { roomId: current.id, id: storedDraft(current.id), became: null })
        setRoomOtherMembers(otherMembers)
        setConversations([])
        setSessionId('')
        reading = current.id
        const page = await roomsApi.conversations(current.id, { limit: 50 }, requestScope)
        if (!live()) return
        setConversations(sortRoomConversations(page.items))
        // Remembered per Room, not per Project: the id names a conversation
        // *in* a Room. A remembered id the viewer can no longer see matches
        // nothing in their list, and the newest visible one is shown instead.
        // A handoff to another Room or Project is not this read's to consume.
        const requested = handoff?.projectId === projectId && handoff.roomId === current.id ? handoff : null
        dropHandoff()
        const remembered = requested?.conversationId ?? readStored(conversationKey(current.id))
        const chosen = page.items.find(item => item.id === remembered) ?? page.items[0]
        setSessionId(chosen?.id ?? '')
        if (requested?.agentId) {
          // A handed-over Agent goes with what this handoff opened: the
          // conversation it named (none, if that one is not readable here —
          // not even a new draft), else the one shown, else a new draft — a
          // new one, so a setup an earlier draft started cannot carry this
          // recipient off.
          const base = { projectId, roomId: current.id, agentId: requested.agentId }
          if (chosen && (!requested.conversationId || chosen.id === requested.conversationId)) {
            setRecipient({ ...base, conversationId: chosen.id, draftId: null })
          } else if (!chosen && !requested.conversationId) {
            const id = nextDraft(current.id)
            setDraft({ roomId: current.id, id, became: null })
            setRecipient({ ...base, conversationId: null, draftId: id })
          }
        }
      } catch (error) {
        if (!live()) return
        // A handoff whose read failed is not carried to a later one.
        dropHandoff()
        if (isConversationAccessRefusal(error)) {
          // The Room itself is refused, not one conversation in it. A refused
          // chosen Room hands the panel to the mainline; a refused mainline
          // is the failure itself.
          dropRefusedRoom()
          if (chosenRoomId && !projectRefused) { leaveChosenRoom(); return }
          if (projectRefused || reading) forgetRefused(projectRefused ? null : reading)
        }
        // Distinguished from "no conversation yet": the mainline read can now
        // fail outright (a Project without one is a broken invariant the
        // server reports as 500), and rendering that as an empty state with a
        // disabled button would show a dead end instead of what went wrong.
        setFailure(errMsg(error))
        toast.error(errMsg(error))
      } finally {
        if (live() && !superseded) {
          settledGeneration.current = generation
          refusalReload.current = false
          setLoading(false)
        }
      }
    })()
    return () => { active = false }
  }, [projectId, requestScope, present, onRoomsArea, chosenRoomId, roomKey, reloadToken])

  /**
   * The Room shown here, or the conversation open in it, was refused to this
   * viewer (401/403/404) after the panel had read it. The panel drops the
   * list and the selection it holds, forgets the remembered conversation, and
   * reads the Project's Room again — which settles on a conversation the
   * viewer can still read, the mainline, or the failure itself.
   *
   * Which of the two was refused is not known yet, so nothing read under the
   * earlier access stays on screen until that read says: the Room's name,
   * members and Room list go too, which stops the list poll of the old Room —
   * also when the read fails for another reason (a 5xx). The chosen Room is
   * kept: only a refusal of the Room itself forgets it.
   */
  const conversationUnreadable = useCallback((error: unknown) => {
    if (!isConversationAccessRefusal(error) || refusalReload.current) return
    refusalReload.current = true
    if (room) writeStored(conversationKey(room.id), '')
    setRoom(null)
    setRoomOtherMembers([])
    setRooms(null)
    setRoomsRevision(value => value + 1)
    setConversations([])
    setSessionId('')
    setExecutionReady(false)
    setExecutionSummary(null)
    setReloadToken(token => token + 1)
  }, [room])
  /**
   * The open conversation's own read was refused. That says nothing yet of
   * the Room — another conversation in it may still be readable — so the
   * recipient handed over for the Room stays, and the reload decides.
   */
  const openConversationRefused = useCallback((error: unknown) => {
    if (isCurrentRead(readGeneration.current)) conversationUnreadable(error)
  }, [conversationUnreadable, isCurrentRead])
  /**
   * The Room's conversation list was refused. The list is read as the viewer
   * of the Room itself, so this is the Room refused: the recipient handed
   * over for it goes at once, before the reload — access coming back by then
   * brings nothing of it back; only a new handoff does. A report asked for
   * before the panel's latest handoff or read is disowned, and the poll goes
   * on to report for itself.
   */
  const roomListRefused = useCallback((error: unknown, asked: number | null) => {
    if (!isConversationAccessRefusal(error) || !isCurrentRead(asked)) return false
    const refusedRoom = room?.id
    if (refusedRoom) setRecipient(bound => bound?.projectId === projectId && bound.roomId === refusedRoom ? null : bound)
    conversationUnreadable(error)
  }, [conversationUnreadable, isCurrentRead, projectId, room])
  /** Answers `false` to a list it disowns, so the poll does not take it as its known revision. */
  const refreshConversations = useCallback((refresh: RoomConversationRefresh, asked: number | null) => {
    if (refusalReload.current || !isCurrentRead(asked)) return false
    if (refresh.state === 'unchanged') return
    // A list whose pages kept disagreeing is shown as none until a whole one arrives.
    setConversations(refresh.state === 'complete' ? refresh.items : [])
  }, [isCurrentRead])
  /**
   * A list read asked for while the panel's own read is under way (null) speaks
   * for no settled read: it is disowned however that read ends, even when it
   * answers after that read has settled.
   */
  const pollStamp = useCallback(() => isCurrentRead(readGeneration.current) ? readGeneration.current : null, [isCurrentRead])
  // Restarted by every reload, which disowns a list read already out; a read
  // asked for before a handoff that has not restarted it yet, or while a read
  // was under way, is disowned by its stamp.
  useRoomConversationRefresh(present && !onRoomsArea ? room?.id ?? null : null, refreshConversations, requestScope, roomListRefused, reloadToken, pollStamp)

  const selectConversation = useCallback((id: string) => {
    setExecutionReady(false)
    setSessionId(id)
    setNavigatorOpen(false)
    if (room) writeStored(conversationKey(room.id), id)
  }, [room])

  const selectRoom = useCallback((roomId: string) => {
    setNavigatorOpen(false)
    setNavigatorTab('conversations')
    if (roomId === room?.id) return
    writeStored(roomKey, roomId)
    setChosenRoomId(roomId)
  }, [room, roomKey])

  const selectedConversation = conversations.find(item => item.id === sessionId) ?? null
  const audienceText = room ? conversationAudienceLabel({
    isMainline: room.is_mainline,
    roomOtherMemberNames: roomOtherMembers,
    audience: selectedConversation?.audience ?? null,
  }, t) : ''
  // The phone drawer lists the Room's conversations, so it names the Room's
  // audience; its header names the open conversation's (narrower once frozen).
  const roomAudienceText = room ? roomVisibilityLabel({ isMainline: room.is_mainline, otherMemberNames: roomOtherMembers }, t) : ''

  const focusRefs = useMemo(() => focusRefsFor(pathname), [pathname])

  const currentFileAvailability = useMemo(() => {
    if (!currentFileAttachment) return { allowed: false, reason: '' }
    if (currentFileAttachment.status === 'conflict') return { allowed: false, reason: t('conversation_ui.current_file.conflict_reason') }
    if (currentFileAttachment.status === 'offline') return { allowed: false, reason: t('conversation_ui.current_file.offline_reason') }
    if (currentFileAttachment.status === 'unsupported') return { allowed: false, reason: t('conversation_ui.current_file.unsupported_reason') }
    if (currentFileAttachment.byteSize > CONVERSATION_MAX_FILE_SNAPSHOT_BYTES) {
      return { allowed: false, reason: t('conversation_ui.input.current_file_over_limit', {
        excess: formatBytes(currentFileAttachment.byteSize - CONVERSATION_MAX_FILE_SNAPSHOT_BYTES),
        max: formatBytes(CONVERSATION_MAX_FILE_SNAPSHOT_BYTES),
      }) }
    }
    if (conversationFolderIds === null) return { allowed: false, reason: t('conversation_ui.current_file.not_initialized_reason') }
    if (!conversationFolderIds.includes(currentFileAttachment.projectFolderId)) {
      return { allowed: false, reason: t('conversation_ui.current_file.outside_reason') }
    }
    return { allowed: true, reason: '' }
  }, [conversationFolderIds, currentFileAttachment, t])

  const implicitInputResource = onFilesArea && currentFileAttachment && currentFileIncluded && currentFileAvailability.allowed
    ? currentFileAttachment
    : null

  /**
   * Leave the composer bound to no conversation until the user explicitly
   * opens a draft and reviews its execution context.
   */
  const startThread = useCallback(() => {
    if (!room) return
    // A new conversation is shown at once, not behind the open switcher.
    setNavigatorOpen(false)
    setSessionId('')
    setExecutionReady(false)
    // A draft that already became its conversation is not offered again.
    setDraft(current => current?.roomId === room.id && current.became ? { roomId: room.id, id: storedDraft(room.id), became: null } : current)
  }, [room])

  /**
   * A draft's own setup made its conversation. It opens only while that draft
   * is still the one shown; otherwise (the person moved on, or a handoff
   * started another draft) it is just listed. The draft's recipient moves
   * with it into the conversation it became.
   */
  const draftConversationCreated = useCallback((roomId: string, fromDraft: string | undefined, conversation: RoomConversationRecord) => {
    const current = draftRef.current
    if (current?.roomId !== roomId) return
    setConversations(list => [conversation, ...list.filter(item => item.id !== conversation.id)])
    if (current.id !== fromDraft || current.became || sessionIdRef.current !== '') return
    setSessionId(conversation.id)
    writeStored(conversationKey(roomId), conversation.id)
    nextDraft(roomId)
    setDraft({ ...current, became: conversation.id })
    setRecipient(bound => bound?.roomId === roomId && bound.conversationId === null && bound.draftId === fromDraft
      ? { ...bound, conversationId: conversation.id }
      : bound)
  }, [])

  if (onRoomsArea) return null

  const trigger = !open && (
      <Button
        ref={triggerRef}
        size="sm"
        variant="outline"
        // From md up the Shell's quick capture and the Personal Assistant hold the
        // content's lower-right corner; this sits beside them, centred on their row. It floats
        // over the page, so it is opaque. On a phone it is finger-sized, and the content under it
        // ends with room to scroll clear of it (`--launcher-clearance`).
        data-project-chat-trigger=""
        className="fixed bottom-[calc(1rem+var(--shell-tab-bar)+var(--app-safe-bottom))] left-4 z-40 bg-card text-foreground shadow max-md:min-h-[44px] max-md:px-3.5 md:bottom-[1.875rem] md:left-auto md:right-[9rem]"
        onClick={() => setOpen(true)}
        aria-label={t('collab_ui.sidecar.open_label')}
      >
        <MessageSquare className="size-4" />
        {t('collab_ui.sidecar.open')}
      </Button>
  )
  if (!present) return trigger

  const expand = transfer && spaceId && room && selectedConversation && (
    <Button size={mobile ? 'sm' : 'icon-sm'} variant="ghost" disabled={expanding}
      aria-label={t('agent_work.expand_chat')} title={t('agent_work.expand_chat')}
      onClick={async () => {
        setExpanding(true)
        try {
          // Flush while Files & Code still owns the editor. Only the server-
          // checked snapshot reference may cross into the same conversation.
          const part = await implicitInputResource?.flushForSend()
          if (sessionIdRef.current !== sessionId || !asideRef.current) return
          if (implicitInputResource && !part) throw new Error(t('management_ui.file_editor.draft_not_saved'))
          const nonce = crypto.randomUUID()
          transfer.current = { nonce, spaceId, projectId, roomId: room.id, sessionId, focusRefs,
            recipient: recipient?.projectId === projectId && recipient.roomId === room.id && recipient.conversationId === sessionId
              ? recipient.agentId : undefined,
            file: implicitInputResource && part ? { ...implicitInputResource, flushForSend: async () => part } : null }
          navigate('/agent-work', { state: { sidecar: nonce } })
        } catch (cause) { toast.error(errMsg(cause)) }
        finally { setExpanding(false) }
      }}>
      <Maximize2 className="size-4" />{mobile && t('agent_work.expand_chat')}
    </Button>
  )
  const navigator = room && (<>
    <ProjectPrivateChats key={projectId} projectId={projectId} />
    <SidecarNavigator
      projectName={null}
      currentRoomId={room.id}
      conversations={conversations}
      selectedConversationId={sessionId}
      spaceId={spaceId}
      rooms={rooms}
      roomsFailure={roomsFailure}
      tab={navigatorTab}
      onTabChange={setNavigatorTab}
      onSelectConversation={selectConversation}
      onSelectRoom={selectRoom}
    />
  </>)

  return <>
    {trigger}
    <aside
      ref={asideRef}
      hidden={parked}
      className={
        // Below `lg` the shell is a single column, so a panel that takes part
        // of the row would halve the page it is meant to sit beside. There it
        // overlays instead. At `lg` it sits beside the page, stuck to the top
        // of the scroll container at that container's height.
        // The Shell's quick capture floats beside this panel (useProjectContentEdge),
        // so the panel keeps no empty band for it under its footer.
        'reading-touch project-chat-safe-overlay fixed right-0 z-40 flex min-h-0 w-[min(22rem,100vw)] flex-col overflow-hidden overscroll-none '
        + 'border-l border-border bg-card shadow-xl '
        + 'lg:relative lg:sticky lg:top-0 lg:z-auto lg:self-start lg:w-[var(--sidecar-w)] lg:h-[var(--sidecar-h,100dvh)] lg:shadow-none'
      }
      style={{
        ['--sidecar-w' as string]: `${width}px`,
        ...(height ? { ['--sidecar-h' as string]: `${height}px` } : {}),
      } as React.CSSProperties}
      data-testid={parked ? undefined : 'project-chat-sidecar'}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Project chat"
        aria-valuenow={width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={maxWidth}
        tabIndex={0}
        className="absolute inset-y-0 left-0 z-10 hidden w-1.5 cursor-col-resize hover:bg-primary/30 focus-visible:bg-primary/40 lg:block"
        onPointerDown={startResize}
        onKeyDown={event => {
          // Left widens, matching the drag: the edge moves left.
          if (event.key === 'ArrowLeft' && width < maxWidth) resize(width + 16)
          if (event.key === 'ArrowRight') resize(width - 16)
        }}
      />
      {mobile && <MobileConversationNavigation
        title={conversations.find(item => item.id === sessionId)?.title || t('collab_ui.conversation.new')}
        room={room?.is_mainline ? t('collab_ui.rooms.default_room') : room?.title ?? t('collab_ui.sidecar.title')}
        audience={roomAudienceText} conversationAudience={audienceText}
        conversations={conversations} selected={sessionId} spaceId={spaceId}
        onSelect={selectConversation} onNew={startThread}
        back={<MobileConversationBack label={t('collab_ui.mobile.back')} onClick={() => setOpen(false)} />}
      >
        <DialogClose asChild>
          <Button variant="ghost" size="sm" disabled={!room} onClick={() => { setNavigatorTab('rooms'); setNavigatorOpen(true) }} data-testid="sidecar-mobile-rooms">{t('collab_ui.sidecar.tab_rooms')}</Button>
        </DialogClose>
        {expand}
        <Button asChild variant="ghost" size="sm"><Link to={room ? `/projects/${projectId}/rooms?room=${room.id}&view=members` : `/projects/${projectId}/rooms`}>{t('collab_ui.conversation.members_link')}</Link></Button>
      </MobileConversationNavigation>}
      {mobile && attention && (
        <div className="max-h-[20dvh] shrink-0 overflow-y-auto overscroll-y-contain bg-muted p-2">
          {attention}
        </div>
      )}
      {!mobile && (
        <Popover open={open && navigatorOpen && Boolean(room)} onOpenChange={value => {
          if (value) setNavigatorTab('conversations')
          setNavigatorOpen(value)
        }}>
          <PopoverAnchor asChild>
            <div className="hidden shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-2.5 lg:flex" data-testid="sidecar-desktop-header">
              <div className="flex h-8 min-w-0 flex-1 flex-col">
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-[1.125rem] w-full shrink-0 justify-start gap-1.5 px-0 text-left text-base font-semibold leading-none text-foreground hover:bg-transparent hover:text-foreground"
                    aria-label={navigatorOpen ? t('collab_ui.sidecar.hide_switcher') : t('collab_ui.sidecar.switch')}
                    disabled={!room}
                    data-testid="sidecar-switcher"
                  >
                    <span className="min-w-0 truncate">{selectedConversation?.title || t('collab_ui.conversation.new')}</span>
                    {navigatorOpen ? <ChevronUp className="size-3.5 shrink-0" /> : <ChevronDown className="size-3.5 shrink-0" />}
                  </Button>
                </PopoverTrigger>
                <p className="h-3.5 shrink-0 truncate text-[11px] leading-[0.875rem] text-muted-foreground" data-testid="sidecar-audience">
                  {room && <>
                    {sidecarRoomName(room, null, t)} · {t('collab_ui.sidecar.visible_to', { audience: audienceText })}
                  </>}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {expand}
                <Button size="icon-sm" variant="ghost" disabled={!room} onClick={startThread} aria-label={t('collab_ui.sidecar.new_thread')}>
                  <Plus className="size-4" />
                </Button>
                <Button size="icon-sm" variant="ghost" onClick={() => setOpen(false)} aria-label={t('collab_ui.sidecar.close_label')}>
                  <PanelRightClose className="size-4" />
                </Button>
              </div>
            </div>
          </PopoverAnchor>
          <PopoverContent
            sideOffset={8}
            collisionPadding={8}
            aria-label={t('collab_ui.sidecar.switch')}
            className="flex w-[calc(var(--radix-popover-trigger-width)-16px)] max-w-[calc(100vw-16px)] max-h-[min(32rem,var(--radix-popover-content-available-height))] flex-col overflow-hidden p-0"
          >
            {navigator}
          </PopoverContent>
        </Popover>
      )}

      {/* The phone switcher is reached from the conversation menu. */}
      {mobile && navigatorOpen && room && (
        <div className="shrink-0 border-b border-border px-2 py-1">
          <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setNavigatorOpen(false)} data-testid="sidecar-mobile-back-to-conversation">
            <ArrowLeft className="size-4" />{t('collab_ui.sidecar.hide_switcher')}
          </Button>
        </div>
      )}
      {mobile && navigatorOpen && navigator}

      {loading || (!ProjectSidecarConversation && !failure) ? (
        <div className="p-3"><Skeleton className="h-24 w-full" /></div>
      ) : failure ? (
        <p className="p-3 text-xs text-destructive">{failure}</p>
      ) : !room || !ProjectSidecarConversation ? null : (
        // Kept mounted under the switcher, so a draft and the scroll position
        // survive a look at the other conversations.
        <div className={mobile && navigatorOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
          {/* The same conversation module the full Room page renders: one
              implementation of what a conversation is, two places it is read. */}
          <AttentionInSight value={!parked && !(mobile && navigatorOpen)}>
          <ProjectSidecarConversation
              spaceId={spaceId}
              projectId={projectId}
              roomId={room.id}
              sessionId={sessionId}
              draftId={draft?.roomId === room.id ? draft.id : undefined}
              recipientAgentId={recipient?.projectId === projectId && recipient.roomId === room.id
                && (recipient.conversationId !== null
                  ? recipient.conversationId === sessionId
                  : sessionId === '' && recipient.draftId === draft?.id)
                ? recipient.agentId : undefined}
              onClearRecipient={() => setRecipient(null)}
              conversations={conversations}
              executionReady={executionReady}
              executionSummary={executionSummary}
              implicitInputResource={implicitInputResource}
              composerAttachments={onFilesArea && currentFileAttachment && (
                <CurrentFileBar
                  attachment={currentFileAttachment}
                  included={currentFileIncluded}
                  availability={currentFileAvailability}
                  onToggle={() => setCurrentFileIncluded(value => !value)}
                />
              )}
              focusRefs={focusRefs}
              onConversationCreated={conversation => draftConversationCreated(room.id, draft?.roomId === room.id ? draft.id : undefined, conversation)}
              onNewConversation={startThread}
              onReadyChange={setExecutionReady}
              onSummaryChange={setExecutionSummary}
              onReadError={openConversationRefused}
              onConversationUpdated={conversation => {
                // Keep the selected Conversation's server metadata current
                // after a send or an explicit setup action.
                setSessionId(current => (current === conversation.id ? current : conversation.id))
                setConversations(current => sortRoomConversations(current.some(item => item.id === conversation.id)
                  ? current.map(item => (item.id === conversation.id ? { ...item, ...conversation } : item))
                  : [conversation, ...current]))
                writeStored(conversationKey(room.id), conversation.id)
              }}
            />
          </AttentionInSight>
        </div>
      )}
      <div className="flex items-center justify-start border-t border-border px-3 py-1.5">
        <Link
          // Always naming the Room and the conversation: the Room page opens
          // exactly what the link names, and the panel's Room is the mainline.
          to={room
            ? (sessionId
              ? `/projects/${projectId}/rooms?room=${room.id}&conversation=${sessionId}`
              : `/projects/${projectId}/rooms?room=${room.id}&new=1`)
            : `/projects/${projectId}/rooms`}
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:underline"
        >
          <X className="size-3 rotate-45" />
          {t('collab_ui.sidecar.open_room')}
        </Link>
      </div>
    </aside>
  </>
}

function CurrentFileBar({
  attachment,
  included,
  availability,
  onToggle,
}: {
  attachment: CurrentFileAttachment
  included: boolean
  availability: { allowed: boolean; reason: string }
  onToggle: () => void
}) {
  const { t } = useAppTranslation()
  const stateLabel = t(attachment.sourceState === 'draft' ? 'conversation_ui.current_file.draft' : 'conversation_ui.current_file.saved')
  const statusLabel = attachment.status === 'saving' ? t('conversation_ui.current_file.saving') : attachment.status === 'conflict' ? t('conversation_ui.current_file.conflict') : null
  const disabled = !availability.allowed
  return (
    <div className="shrink-0 border-b border-border bg-muted/20 px-3 py-2" data-testid="current-file-bar">
      <div className="flex items-start gap-2">
        <FileCode2 className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <span>{t('conversation_ui.current_file.title')}</span>
            <span className="rounded border px-1 text-[9px] font-normal text-muted-foreground">{stateLabel}</span>
            {statusLabel && <span className="text-[10px] text-warning">{statusLabel}</span>}
          </div>
          <div className="truncate font-mono text-[10px] text-muted-foreground" title={attachment.relativePath}>
            {attachment.relativePath} · {formatBytes(attachment.byteSize)}
          </div>
          {attachment.selection && (
            <div className="text-[10px] text-muted-foreground">
              {t('conversation_ui.current_file.selection', { range: `L${attachment.selection.start_line}:C${attachment.selection.start_column}–L${attachment.selection.end_line}:C${attachment.selection.end_column}` })}
            </div>
          )}
          {disabled && <p className="mt-1 text-[10px] text-warning">{availability.reason}</p>}
        </div>
        <Button
          type="button"
          size="sm"
          variant={included && !disabled ? 'secondary' : 'ghost'}
          className="h-6 shrink-0 gap-1 px-2 text-[10px] max-md:h-[44px] max-md:min-w-[44px]"
          disabled={disabled}
          onClick={onToggle}
          aria-label={included && !disabled ? t('conversation_ui.current_file.remove') : t('conversation_ui.current_file.add')}
          title={disabled ? availability.reason : undefined}
        >
          {included && !disabled ? <><Check className="size-3" /> {t('conversation_ui.current_file.included')}</> : t('conversation_ui.current_file.add_short')}
        </Button>
      </div>
    </div>
  )
}
