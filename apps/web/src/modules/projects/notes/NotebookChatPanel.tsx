import { spacePath } from '../../../core/navigation'
import { useNoteDock } from '../../../components/editor/NoteDock'
import { useConversationDraft } from '../../conversation/useConversationDraft'
import { useAppTranslation } from '../../../i18n'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { projectNotebookChatApi, notesApi, sessionsApi, type ModelProviderOut } from '../../../api/client'
import type { Message } from '../../../types/api'
import { ConversationEntryView, ConversationView } from '../../conversation/ConversationView'
import { Button } from '../../../components/ui/button'
import { Select } from '../../../components/ui/select'
import { errMsg } from '../../../lib/utils'
import { defaultModelProvider } from '../../providers/defaultProvider'
import { useAuth } from '../../../contexts/AuthContext'
import { scopedUserStorageKey } from '../../../lib/sessionResidue'

interface NotebookEdit { note_id: string; version: number; conflict: boolean }
interface ChatMessage {
  id?: string
  role: string
  content: string
  error?: boolean
  review?: boolean
  notebookEdit?: NotebookEdit | null
}

function notebookSessionKey(userId: string, projectId: string) {
  return scopedUserStorageKey('notebook-chat-session', userId, projectId)
}

function readNotebookSessionId(userId: string | undefined, projectId: string): string | undefined {
  if (!userId) return undefined
  try { return window.localStorage.getItem(notebookSessionKey(userId, projectId)) ?? undefined } catch { return undefined }
}

function writeNotebookSessionId(userId: string | undefined, projectId: string, sessionId: string): void {
  if (!userId) return
  try { window.localStorage.setItem(notebookSessionKey(userId, projectId), sessionId) } catch { /* ignore */ }
}

/**
 * Multi-turn conversation grounded in the Project's notes and selected evidence,
 * living beside the Project's notes surface. Each turn calls
 * a keyed notebook-chat command and waits for its durable reply; when the reply includes a
 * notebook edit, the note already changed by the time the turn renders —
 * `onNotebookChanged` lets the surface reload its notes immediately.
 * The model may also create a brand-new note (see areaService.ts
 * notebookChat) rather than only editing one of the starter notes.
 */
export function NotebookChatPanel({
  projectId,
  initialSession,
  spaceId,
  providers,
  noteTitleById,
  onNotebookChanged,
}: {
  projectId: string
  initialSession?: string
  spaceId?: string
  providers: ModelProviderOut[]
  noteTitleById: Map<string, string>
  onNotebookChanged: () => void
}) {
  const show = useNoteDock()?.show
  useEffect(() => { if (initialSession) show?.('assistant') }, [initialSession, show])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const { currentUser } = useAuth()
  const userId = currentUser?.id
  const [sessionId, setSessionId] = useState<string | undefined>(() => initialSession ?? readNotebookSessionId(userId, projectId))
  const { t } = useAppTranslation()
  const draftKey = `notebook:${spaceId ?? ''}:${projectId}:${sessionId ?? 'new'}`
  const { value: input, setValue: setInput } = useConversationDraft({
    destination: draftKey, flushOnUnmount: true,
    initialValue: () => '', textOf: value => value, withText: (_value, text) => text,
  })
  const [sending, setSending] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(Boolean(sessionId))
  const [provider, setProvider] = useState('')

  useEffect(() => {
    setProvider(defaultModelProvider(providers)?.id ?? '')
  }, [providers])

  useEffect(() => {
    if (!sessionId) {
      setLoadingHistory(false)
      return
    }
    let cancelled = false
    setLoadingHistory(true)
    sessionsApi.messages(sessionId, { spaceId })
      .then((rows: Message[]) => {
        if (cancelled) return
        setMessages(rows.map(m => ({
          id: m.id, role: m.role, content: m.content,
          error: Boolean(m.metadata_json?.error),
          review: m.metadata_json?.notebook_review === true,
          notebookEdit: (m.metadata_json?.notebook_edit as NotebookEdit | null | undefined) ?? null,
        })))
      })
      .catch(e => { if (!cancelled) toast.error(errMsg(e)) })
      .finally(() => { if (!cancelled) setLoadingHistory(false) })
    return () => { cancelled = true }
    // Only reload from the server for the session restored from storage on
    // mount — sessions created during this conversation already live in
    // local state, same rationale as ChatPanel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function send(text = input) {
    const message = text.trim()
    if (!message || sending || loadingHistory || !provider) return
    setInput('')
    setMessages(m => [...m, { role: 'user', content: message }])
    setSending(true)
    try {
      const result = await projectNotebookChatApi.send(projectId, {
        message, session_id: sessionId, execution: { model_provider_id: provider },
      })
      setSessionId(result.session_id)
      writeNotebookSessionId(userId, projectId, result.session_id)
      if (result.ok) {
        setMessages(m => [...m, { role: 'assistant', content: result.reply ?? '', review: result.notebook_review, notebookEdit: result.notebook_edit ?? null }])
        if (result.notebook_edit) onNotebookChanged()
      } else {
        setMessages(m => [...m, { role: 'assistant', content: result.error ?? t('conversation_ui.notebook.failed'), error: true }])
      }
    } catch (e) {
      toast.error(errMsg(e))
      setMessages(m => [...m, { role: 'assistant', content: errMsg(e), error: true }])
    } finally {
      setSending(false)
    }
  }

  // Typing changes none of these, so it leaves the messages as they are drawn.
  const rows = useMemo(() => messages.map((message, index) => {
    const id = message.id ?? `entry-${index}`
    return <ConversationEntryView key={id} entry={{
      id,
      role: message.role === 'user' ? 'user' : 'assistant',
      content: message.content,
      error: message.error,
      extra: message.review ? (
        <p role="status" className="mt-2 rounded-md border border-border p-3 text-sm">
          {t('conversation_ui.notebook.review')}
        </p>
      ) : message.notebookEdit ? (
        <NotebookEditCard
          edit={message.notebookEdit}
          title={noteTitleById.get(message.notebookEdit.note_id) ?? t('conversation_ui.notebook.note')}
          onUndone={onNotebookChanged}
        />
      ) : null,
    }} />
  }), [messages, noteTitleById, onNotebookChanged, t])

  return (
    <div className="flex h-full min-h-[24rem] flex-col gap-2">
      <p className="text-xs text-muted-foreground">{t('conversation_ui.notebook.help')}</p>
      <Select value={provider} onChange={setProvider} ariaLabel={t('conversation_ui.notebook.provider')} options={providers.map((p) => ({ value: p.id, label: p.name }))} />
      <div className="min-h-0 flex-1">
        <ConversationView
          empty={messages.length === 0}
          awaitingTurn={sending}
          projectId={projectId}
          sending={sending}
          loadingHistory={loadingHistory}
          input={input}
          onInputChange={setInput}
          onSend={() => void send()}
          voiceDestination={spaceId && sessionId && provider ? {
            title: t('conversation_ui.voice.open_original'),
            href: spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}/notes?notebookSession=${encodeURIComponent(sessionId)}`),
            spaceId,
            draftKey,
            verifyWritable: async signal => {
              await sessionsApi.get(sessionId, { spaceId, signal })
              return true
            },
            send: (message, key, signal) => projectNotebookChatApi.submit(projectId, {
              session_id: sessionId, message,
              execution: { model_provider_id: provider },
            }, key, { spaceId, signal }),
          } : undefined}
          onVoiceSend={text => void send([input.trim(), text].filter(Boolean).join('\n\n'))}
          placeholder={t('conversation_ui.notebook.ask')}
          emptyTitle={t('conversation_ui.notebook.title')}
          emptyDescription={t('conversation_ui.notebook.help')}
        >
          {rows}
        </ConversationView>
      </div>
    </div>
  )
}

function NotebookEditCard({ edit, title, onUndone }: { edit: NotebookEdit; title: string; onUndone: () => void }) {
  const { t } = useAppTranslation()
  const [undoing, setUndoing] = useState(false)
  const [undone, setUndone] = useState(false)

  async function undo() {
    setUndoing(true)
    try {
      // Undo restores the whole revision before this edit, so it is refused
      // once the note moved on; that later work would otherwise vanish.
      await notesApi.rollback(edit.note_id, edit.version - 1, edit.version)
      setUndone(true)
      toast.success(t('conversation_ui.notebook.done'))
      onUndone()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setUndoing(false)
    }
  }

  return (
    <div className="mt-2 rounded-md border border-border bg-background p-3 text-foreground">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{t(edit.conflict ? 'conversation_ui.notebook.conflict' : 'conversation_ui.notebook.updated', {title})}</span>
        {undone ? (
          <span className="text-[11px] text-muted-foreground">{t('conversation_ui.notebook.undone')}</span>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void undo()} disabled={undoing}>{t(undoing ? 'conversation_ui.notebook.undoing' : 'conversation_ui.notebook.undo')}</Button>
        )}
      </div>
    </div>
  )
}
