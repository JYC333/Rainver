import { useState, useEffect, useRef } from 'react'
import { MessageSquare } from 'lucide-react'
import { toast } from 'sonner'
import { useSearchParams } from 'react-router-dom'
import type { AllSpacesSource } from '@rainver/protocol'
import { allSpacesApi, sessionsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg, isNotFoundError } from '../../lib/utils'
import type { Session, Message } from '../../types/api'
import { Card, CardTitle } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Pagination } from '../../components/ui/pagination'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Textarea } from '../../components/ui/textarea'
import { StatusBadge } from '../../components/ui/badge'
import { EmptyState } from '../../components/ui/empty-state'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '../../components/ui/table'
import { PartialSpacesNotice, TargetSpaceSelect } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { ProjectFolderSelectors } from '../../components/ProjectFolderSelectors'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'

const PAGE_SIZE = 50
const MESSAGE_ROLES = new Set(['user', 'assistant', 'system'])

export default function SessionsPage() {
  const { activeSpaceId, activeSpaceName } = useSpace()
  const autoOpenRef = useRef(false)
  return <SpaceSessions key={activeSpaceId ?? ''} activeSpaceId={activeSpaceId} activeSpaceName={activeSpaceName} autoOpenRef={autoOpenRef} />
}

function SpaceSessions({ activeSpaceId, activeSpaceName, autoOpenRef }: {
  activeSpaceId: ReturnType<typeof useSpace>['activeSpaceId']
  activeSpaceName: ReturnType<typeof useSpace>['activeSpaceName']
  autoOpenRef: { current: boolean }
}) {
  const { t } = useAppTranslation()
  const [searchParams] = useSearchParams()
  const [sessions, setSessions]             = useState<Session[]>([])
  const [activeSession, setActiveSession]   = useState<Session | null>(null)
  const [sessionNotFound, setSessionNotFound] = useState(false)
  const [messages, setMessages]             = useState<Message[]>([])
  const [title, setTitle]                   = useState('')
  const [projectId, setProjectId]           = useState('')
  const [folder, setFolder]           = useState('')
  const [msgInput, setMsgInput]             = useState('')
  const [loading, setLoading]               = useState(false)
  const [offset, setOffset] = useState(0)
  const [total, setTotal] = useState(0)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [sources, setSources] = useState<AllSpacesSource[]>()
  // Over all Spaces nothing is created until the person names one.
  const [chosenSpaceId, setChosenSpaceId] = useState<string | null>(null)
  const targetSpaceId = activeSpaceId ?? chosenSpaceId
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let current = true
    const request = new AbortController()
    setListLoading(true)
    setListError(null)
    const params = { limit: String(PAGE_SIZE), offset: String(offset) }
    const options = { signal: request.signal }
    ;(activeSpaceId ? sessionsApi.list(params, { ...options, spaceId: activeSpaceId }) : allSpacesApi.list<Session>('sessions', params, options))
      .then(result => {
        if (!current) return
        setSessions(result.items)
        setTotal(result.total ?? 0)
        setSources('spaces' in result ? result.spaces : undefined)
      })
      .catch(error => {
        if (!current) return
        setSessions([])
        setTotal(0)
        setListError(errMsg(error))
      })
      .finally(() => { if (current) setListLoading(false) })
    return () => { current = false; request.abort() }
  }, [activeSpaceId, offset, refresh])

  const sessionRequest = useRef(0)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  function isCurrentSessionRequest(request: number) {
    return mounted.current && request === sessionRequest.current
  }

  // Auto-open a specific session when deep-linked via ?open=<sessionId> (e.g. from Space Today).
  useEffect(() => {
    if (!activeSpaceId || autoOpenRef.current) return
    const openId = searchParams.get('open')
    if (!openId) return
    autoOpenRef.current = true
    openSession(openId, activeSpaceId)
  // openSession is redeclared every render; the deep link is honoured once, guarded by autoOpenRef.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSpaceId, searchParams])

  async function createSession() {
    if (!targetSpaceId) return
    try {
      await sessionsApi.create({ title: title || undefined, project_id: projectId || undefined, project_folder_id: folder || undefined }, undefined, { spaceId: targetSpaceId })
      setTitle(''); setProjectId(''); setFolder('')
      toast.success(t('sessions_ui.sessions.created'))
      setOffset(0)
      setRefresh(value => value + 1)
    } catch (e) { toast.error(errMsg(e)) }
  }

  async function openSession(id: string, spaceId: string) {
    const request = ++sessionRequest.current
    setSessionNotFound(false)
    setActiveSession(null)
    setMessages([])
    setMsgInput('')
    try {
      const [sess, msgs] = await Promise.all([sessionsApi.get(id, { spaceId }), sessionsApi.messages(id, { spaceId })])
      if (!isCurrentSessionRequest(request)) return
      setActiveSession(sess)
      setMessages(msgs)
    } catch (e) {
      if (!isCurrentSessionRequest(request)) return
      if (isNotFoundError(e)) {
        setActiveSession(null)
        setMessages([])
        setSessionNotFound(true)
      } else {
        toast.error(errMsg(e))
      }
    }
  }

  function showMissingSession(request: number) {
    if (!isCurrentSessionRequest(request)) return
    sessionRequest.current++
    setActiveSession(null)
    setMessages([])
    setSessionNotFound(true)
    setRefresh(value => value + 1)
  }

  async function reportSessionActionError(error: unknown, { id, space_id }: Session, request: number) {
    // An operation 404 can also mean the action itself was unavailable.
    if (isCurrentSessionRequest(request) && isNotFoundError(error)) {
      try {
        await sessionsApi.get(id, { spaceId: space_id })
      } catch (readError) {
        if (isCurrentSessionRequest(request) && isNotFoundError(readError)) {
          showMissingSession(request)
          return
        }
      }
    }
    if (mounted.current) toast.error(errMsg(error))
  }

  async function sendMessage() {
    if (!activeSession || !msgInput.trim()) return
    const request = sessionRequest.current
    const draft = msgInput
    try {
      await sessionsApi.addMessage(activeSession.id, { content: draft.trim() }, undefined, { spaceId: activeSession.space_id })
    } catch (e) {
      await reportSessionActionError(e, activeSession, request)
      return
    }
    if (!isCurrentSessionRequest(request)) return
    setMsgInput(current => current === draft ? '' : current)
    try {
      const updated = await sessionsApi.messages(activeSession.id, { spaceId: activeSession.space_id })
      if (isCurrentSessionRequest(request)) setMessages(updated)
    } catch (e) {
      if (!isCurrentSessionRequest(request)) return
      if (isNotFoundError(e)) showMissingSession(request)
      else toast.error(errMsg(e))
    }
  }

  async function reflect() {
    if (!activeSession) return
    const request = sessionRequest.current
    setLoading(true)
    try {
      const result = await sessionsApi.reflect(activeSession.id, undefined, { spaceId: activeSession.space_id })
      if (mounted.current) toast.success(t('sessions_ui.sessions.reflected', { count: result.proposals_created }))
    } catch (e) { await reportSessionActionError(e, activeSession, request) }
    finally { setLoading(false) }
  }

  return (
    <div className="p-6 space-y-6">
      {/* Page header */}
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <MessageSquare className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('sessions_ui.sessions.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('sessions_ui.sessions.subtitle')}</p>
        </div>
      </div>

      <Card>
        <CardTitle>{t('sessions_ui.sessions.new')}</CardTitle>
        <p className="text-xs text-muted-foreground mb-3">
          {t('sessions_ui.sessions.viewing', { space: activeSpaceId ? activeSpaceName ?? activeSpaceId : t('space.all') })}
        </p>
        {!activeSpaceId && <TargetSpaceSelect value={chosenSpaceId} className="mb-3 sm:max-w-xs"
          onChange={value => { setChosenSpaceId(value || null); setProjectId(''); setFolder('') }} />}
        <div className="grid grid-cols-1 gap-3 mb-3 sm:grid-cols-2">
          <div>
            <Label>{t('sessions_ui.sessions.title_optional')}</Label>
            <Input
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder={t('sessions_ui.sessions.title_placeholder')}
              onKeyDown={e => e.key === 'Enter' && createSession()}
            />
          </div>
          {targetSpaceId && <ProjectFolderSelectors key={targetSpaceId} spaceId={targetSpaceId} projectId={projectId} folderId={folder} onProjectChange={setProjectId} onFolderChange={setFolder} />}
        </div>
        <Button onClick={createSession} disabled={!targetSpaceId}>{t('sessions_ui.sessions.create')}</Button>
      </Card>

      <Card>
        <CardTitle>{t('sessions_ui.sessions.list')}</CardTitle>
        {!listLoading && listError === null && <PartialSpacesNotice sources={sources} onRetry={() => setRefresh(value => value + 1)} />}
        {listLoading ? <div className="h-24" aria-busy="true" /> : listError !== null ? (
          <div role="alert" className="mt-2 space-y-2 text-sm text-destructive">
            <p>{listError}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>{t('pagination.retry')}</Button>
              {offset > 0 && (
                <Button size="sm" variant="outline" onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
                  {t('core_ui.pagination.previous')}
                </Button>
              )}
            </div>
          </div>
        ) : sessions.length === 0
          ? <p className="text-muted-foreground text-center py-10 text-sm">
              {t('sessions_ui.sessions.empty')}
            </p>
          : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('sessions_ui.sessions.col_title')}</TableHead>
                  <TableHead>{t('sessions_ui.sessions.col_status')}</TableHead><TableHead>{t('sessions_ui.sessions.col_created')}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sessions.map(s => (
                  <TableRow key={s.id}>
                    <TableCell>{s.title ?? <span className="text-muted-foreground">{t('sessions_ui.sessions.untitled')}</span>}
                      {!activeSpaceId && <SpaceBadge spaceId={s.space_id} className="ml-2" />}</TableCell>
                    <TableCell><StatusBadge status={s.status} /></TableCell>
                    <TableCell className="text-muted-foreground text-xs">{formatDateTime(s.created_at)}</TableCell>
                    <TableCell>
                      <Button variant="ghost" size="sm" onClick={() => openSession(s.id, s.space_id)}>{t('sessions_ui.sessions.open')}</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        {!listLoading && listError === null && <Pagination total={total} limit={PAGE_SIZE} offset={offset} onChange={setOffset} />}
      </Card>

      {sessionNotFound && (
        <Card>
          <EmptyState
            title={t('sessions_ui.sessions.not_found')}
            description={t('sessions_ui.sessions.not_found_description')}
          />
        </Card>
      )}

      {!sessionNotFound && activeSession && (
        <Card>
          <CardTitle>{t('sessions_ui.sessions.session_title', { title: activeSession.title ?? t('sessions_ui.sessions.untitled') })}
            {!activeSpaceId && <SpaceBadge spaceId={activeSession.space_id} className="ml-2" />}</CardTitle>
          <div className="flex flex-col gap-2.5 max-h-72 overflow-y-auto mb-4 pr-1">
            {messages.length === 0
              ? <p className="text-muted-foreground text-center py-6 text-sm">{t('sessions_ui.sessions.no_messages')}</p>
              : messages.map(m => (
                <div
                  key={m.id}
                  className={`px-3 py-2.5 rounded-lg max-w-[80%] text-sm ${
                    m.role === 'user'
                      ? 'self-end bg-primary/15 text-foreground'
                      : 'self-start bg-card border border-border'
                  }`}
                >
                  <span className="text-[11px] text-muted-foreground mr-2">{MESSAGE_ROLES.has(m.role) ? t(`sessions_ui.sessions.role.${m.role}`) : m.role}</span>
                  {m.content}
                </div>
              ))}
          </div>
          <Textarea
            value={msgInput}
            onChange={e => setMsgInput(e.target.value)}
            placeholder={t('sessions_ui.sessions.message_placeholder')}
            className="mb-3"
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                sendMessage()
              }
            }}
          />
          <div className="flex gap-2">
            <Button onClick={sendMessage} disabled={!msgInput.trim()}>{t('sessions_ui.sessions.send')}</Button>
            <Button variant="outline" onClick={reflect} disabled={loading}>
              {loading ? t('sessions_ui.sessions.reflecting') : t('sessions_ui.sessions.reflect')}
            </Button>
          </div>
        </Card>
      )}
    </div>
  )
}
