import type { PersonalAssistantConversation } from '@rainver/protocol'
import { TransferReview } from './TransferReview'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Room, RoomConversation, RoomDetail } from '../../types/api'
import { projectsApi } from '../../api/projects'
import { roomsApi } from '../../api/rooms'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { displayRoomTitle } from '../agent_groups/roomTitle'
import { ROOM_RECIPIENT_PARAM } from '../agent_groups/roomRecipient'

const NEW = 'new'
/** One page of a Space's Rooms or a Room's conversations; the next only when the person asks. */
export const ROOM_HANDOFF_PAGE = 50
type Option = { room: Room; label: string }
type More = 'idle' | 'loading' | 'failed'
type SpaceRooms = {
  status: 'loading' | 'ready' | 'failed'
  rooms: Option[]
  /** The offset of the Space's next page, or null once its list has been read to the end. */
  next: number | null
  more: More
}
type Chosen = { key: string; detail: RoomDetail; conversations: RoomConversation[]; next: number | null; more: More }

const nextOffset = (offset: number, page: { items: unknown[]; total: number }) =>
  page.items.length > 0 && offset + page.items.length < page.total ? offset + page.items.length : null

/**
 * Where the person can ask a Room Agent for work from the personal Assistant:
 * they choose a Room they can see, one of its conversations or a new one, and
 * an Agent on its roster, and the Room opens at that conversation with that
 * Agent as the recipient. They write and send the message there, through the
 * Room's own composer and send — under its audience, participants and
 * admission. A separate explicit review can send selected text to an existing
 * conversation before opening it. The Assistant's
 * model takes no part.
 *
 * Each Space is read on its own, a page at a time: a Space that cannot be read
 * is reported and retried by itself while the others stay choosable, and an
 * answer for a Space this list no longer reads (the person left it, or a newer
 * read replaced it) is dropped rather than shown.
 */
export function RoomHandoff({ source, onNavigate }: { source?: PersonalAssistantConversation; onNavigate: () => void }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const { spaces: mine } = useSpace()
  // Rooms of several Spaces are listed together, so each is told apart by label.
  const spaces = useMemo(() => mine.map(space => ({ ...space, name: spaceLabel(space.id) ?? space.name })), [mine, spaceLabel])
  const [bySpace, setBySpace] = useState<Record<string, SpaceRooms>>({})
  const [roomId, setRoomId] = useState('')
  const [conversationId, setConversationId] = useState('')
  const [agentId, setAgentId] = useState('')
  const [chosen, setChosen] = useState<Chosen | null>(null)
  const [roomFailed, setRoomFailed] = useState(false)
  const [roomAttempt, setRoomAttempt] = useState(0)

  /** Per Space: the read whose answers still count, and the Project names its Rooms are titled with. */
  const reads = useRef(new Map<string, { generation: number; controller: AbortController; names: Map<string, string> }>())
  const generation = useRef(0)
  const readSpace = useCallback((space: { id: string; name: string }, offset: number) => {
    let read = reads.current.get(space.id)
    if (offset === 0 || !read) {
      read?.controller.abort()
      read = { generation: ++generation.current, controller: new AbortController(), names: new Map() }
      reads.current.set(space.id, read)
    }
    const owner = read
    const signal = owner.controller.signal
    const live = () => !signal.aborted && reads.current.get(space.id)?.generation === owner.generation
    setBySpace(previous => ({
      ...previous,
      [space.id]: offset === 0 || !previous[space.id]
        ? { status: 'loading', rooms: [], next: null, more: 'idle' }
        : { ...previous[space.id]!, more: 'loading' },
    }))
    const names = offset === 0
      ? projectsApi.list({ limit: 200 }, { spaceId: space.id, signal })
        .then(projects => new Map(projects.items.map(project => [project.id, project.name])))
      : Promise.resolve(owner.names)
    Promise.all([roomsApi.list({ limit: ROOM_HANDOFF_PAGE, offset }, { spaceId: space.id, signal }), names])
      .then(([page, projectNames]) => {
        if (!live()) return
        owner.names = projectNames
        const found = page.items.filter(room => room.status === 'active').map(room => ({
          room, label: `${displayRoomTitle(room, projectNames.get(room.project_id))} · ${space.name}`,
        }))
        setBySpace(previous => {
          const held = offset === 0 ? [] : previous[space.id]?.rooms ?? []
          const rooms = [...held, ...found.filter(option => !held.some(item => item.room.id === option.room.id))]
          return { ...previous, [space.id]: { status: 'ready', rooms, next: nextOffset(offset, page), more: 'idle' } }
        })
      })
      .catch(() => {
        if (!live()) return
        setBySpace(previous => ({
          ...previous,
          [space.id]: offset === 0 || !previous[space.id]
            ? { status: 'failed', rooms: [], next: null, more: 'idle' }
            : { ...previous[space.id]!, more: 'failed' },
        }))
      })
  }, [])

  const spaceIds = useMemo(() => spaces.map(space => space.id).join(','), [spaces])
  useEffect(() => {
    // Every earlier read is disowned, so a Space no longer listed never
    // reappears from a late answer.
    const held = reads.current
    for (const read of held.values()) read.controller.abort()
    held.clear()
    setBySpace({})
    for (const space of spaces) readSpace(space, 0)
    return () => { for (const read of held.values()) read.controller.abort() }
    // Re-read only when the person's Spaces change, not on every context render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceIds, readSpace])

  const listed = spaces.flatMap(space => bySpace[space.id] ? [{ space, state: bySpace[space.id]! }] : [])
  const options = listed.flatMap(item => item.state.rooms).sort((a, b) => a.label.localeCompare(b.label))
  const selected = options.find(option => option.room.id === roomId)?.room
  const selectedKey = selected ? `${selected.space_id}:${selected.id}` : ''

  // The chosen Room's detail and first page of conversations, read in its own Space.
  const roomRequest = useRef(0)
  useEffect(() => {
    const request = ++roomRequest.current
    setChosen(null)
    setRoomFailed(false)
    setConversationId('')
    setAgentId('')
    if (!selected) return
    const scope = { spaceId: selected.space_id }
    Promise.all([roomsApi.get(selected.id, scope), roomsApi.conversations(selected.id, { limit: ROOM_HANDOFF_PAGE, offset: 0 }, scope)])
      .then(([detail, page]) => {
        if (request !== roomRequest.current) return
        setChosen({ key: selectedKey, detail, conversations: page.items.filter(item => item.status === 'active'), next: nextOffset(0, page), more: 'idle' })
      })
      .catch(() => { if (request === roomRequest.current) setRoomFailed(true) })
    // `selected` is what `selectedKey` names; another Space's next page does not re-read it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, roomAttempt])

  const current = selected && chosen?.key === selectedKey ? chosen : null
  const moreConversations = () => {
    if (!current || current.next === null || !selected) return
    const request = roomRequest.current
    const offset = current.next
    setChosen(previous => previous && { ...previous, more: 'loading' })
    roomsApi.conversations(selected.id, { limit: ROOM_HANDOFF_PAGE, offset }, { spaceId: selected.space_id })
      .then(page => {
        if (request !== roomRequest.current) return
        setChosen(previous => {
          if (!previous) return previous
          const found = page.items.filter(item => item.status === 'active' && !previous.conversations.some(held => held.id === item.id))
          return { ...previous, conversations: [...previous.conversations, ...found], next: nextOffset(offset, page), more: 'idle' }
        })
      })
      .catch(() => { if (request === roomRequest.current) setChosen(previous => previous && { ...previous, more: 'failed' }) })
  }

  const agents = (current?.detail.agent_members ?? [])
    .filter(member => member.status === 'active')
    .sort((a, b) => a.agent_name.localeCompare(b.agent_name))
  // Opening needs an explicit conversation: an existing one this list holds, or a new one.
  const conversationChosen = conversationId === NEW || !!current?.conversations.some(item => item.id === conversationId)
  const href = selected && conversationChosen && agents.some(member => member.agent_id === agentId)
    ? `/spaces/${encodeURIComponent(selected.space_id)}/projects/${encodeURIComponent(selected.project_id)}/rooms?${new URLSearchParams({
      room: selected.id,
      ...(conversationId === NEW ? { new: '1' } : { conversation: conversationId }),
      [ROOM_RECIPIENT_PARAM]: agentId,
    })}`
    : null

  const loading = listed.filter(item => item.state.status === 'loading')
  const failed = listed.filter(item => item.state.status === 'failed')
  if (!options.length && loading.length) return <p role="status" className="text-sm text-muted-foreground">{t('personal_assistant.loading')}</p>
  const spaceStates = <>
    {failed.map(({ space }) => (
      <div key={space.id} className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">{t('personal_assistant.room_space_failed', { space: space.name })}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => readSpace(space, 0)}>{t('personal_assistant.room_retry')}</Button>
      </div>
    ))}
    {listed.filter(item => item.state.more === 'failed').map(({ space }) => (
      <p key={space.id} role="alert" className="text-sm text-destructive">{t('personal_assistant.room_space_more_failed', { space: space.name })}</p>
    ))}
    {loading.length > 0 && <p role="status" className="text-xs text-muted-foreground">
      {t('personal_assistant.room_loading_spaces', { spaces: loading.map(item => item.space.name).join(', ') })}</p>}
    {listed.some(item => item.state.next !== null) && <div className="flex flex-wrap gap-2">
      {listed.filter(item => item.state.next !== null).map(({ space, state }) => (
        <Button key={space.id} type="button" size="sm" variant="ghost" disabled={state.more === 'loading'}
          onClick={() => readSpace(space, state.next!)}>{t('personal_assistant.room_more_rooms', { space: space.name })}</Button>
      ))}
    </div>}
  </>
  if (!options.length) return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
      {!failed.length && <p className="text-sm text-muted-foreground">{t('personal_assistant.room_none')}</p>}
      {spaceStates}
    </div>
  )
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
      <p className="text-sm text-muted-foreground">{t('personal_assistant.room_explain')}</p>
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{t('personal_assistant.room_room')}</p>
        <Select ariaLabel={t('personal_assistant.room_room')} portal={false} wrapLabels value={roomId} onChange={setRoomId}
          options={[{ value: '', label: t('personal_assistant.room_choose'), disabled: true }, ...options.map(option => ({ value: option.room.id, label: option.label }))]} />
      </div>
      {spaceStates}
      {selected && roomFailed && <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">{t('personal_assistant.room_load_failed')}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => setRoomAttempt(value => value + 1)}>{t('personal_assistant.room_retry')}</Button>
      </div>}
      {selected && !roomFailed && !current && <p role="status" className="text-sm text-muted-foreground">{t('personal_assistant.loading')}</p>}
      {current && <>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{t('personal_assistant.room_conversation')}</p>
          <Select ariaLabel={t('personal_assistant.room_conversation')} portal={false} wrapLabels value={conversationId} onChange={setConversationId}
            options={[{ value: '', label: t('personal_assistant.room_choose'), disabled: true },
              { value: NEW, label: t('personal_assistant.room_new_conversation') },
              ...current.conversations.map(item => ({ value: item.id, label: item.title || t('collab_ui.room.untitled') }))]} />
          {current.next !== null && <Button type="button" size="sm" variant="ghost" disabled={current.more === 'loading'} onClick={moreConversations}>
            {t('personal_assistant.room_more_conversations')}</Button>}
          {current.more === 'failed' && <p role="alert" className="text-sm text-destructive">{t('personal_assistant.room_conversations_more_failed')}</p>}
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{t('personal_assistant.room_agent')}</p>
          {agents.length
            ? <Select ariaLabel={t('personal_assistant.room_agent')} portal={false} wrapLabels value={agentId} onChange={setAgentId}
              options={[{ value: '', label: t('personal_assistant.room_choose'), disabled: true },
                ...agents.map(member => ({ value: member.agent_id, label: member.role === 'manager' ? t('personal_assistant.room_manager', { name: member.agent_name }) : member.agent_name }))]} />
            : <p className="text-sm text-muted-foreground">{t('personal_assistant.room_no_agents')}</p>}
        </div>
      </>}
      {href && selected && conversationId !== NEW && source?.session_id &&
        <TransferReview key={[source.session_id, roomId, conversationId, agentId].join('/')}
          source={source} target={{ space_id: selected.space_id, project_id: selected.project_id,
            room_id: roomId, conversation_id: conversationId, agent_id: agentId }} />}
      {href
        ? <Button size="sm" asChild><SpaceLink to={href} onClick={onNavigate}>{t('personal_assistant.room_open')}</SpaceLink></Button>
        : <Button size="sm" disabled>{t('personal_assistant.room_open')}</Button>}
    </div>
  )
}
