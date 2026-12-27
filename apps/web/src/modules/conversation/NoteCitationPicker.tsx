import { useEffect, useState } from 'react'
import { NotebookText } from 'lucide-react'
import { NotePointerSchema, type MyNoteRow } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import type { NoteRevision } from '../../types/api'
import { noteBlockHash } from '../../components/editor/noteBlockReferenceLinks'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useConversationScope } from './ConversationScope'

/** Insert an address only. Titles and bodies stay in the person's picker. */
export function NoteCitationPicker({ projectId, insert, disabled, account }: {
  account?: boolean; projectId?: string | null; insert: (text: string) => void; disabled: boolean
}) {
  const { t } = useAppTranslation()
  const { spaceId } = useConversationScope()
  const [open, show] = useState(false)
  const label = t('conversation_ui.cite.title')
  return <Dialog open={open} onOpenChange={show}>
    <Button type="button" variant="ghost" size="icon-sm" disabled={disabled} aria-label={label} title={label}
      onClick={() => show(true)}><NotebookText className="size-4" /></Button>
    {open && <DialogContent className="flex max-h-[85dvh] w-[calc(100%-2rem)] flex-col gap-3 overflow-y-auto [&>button]:shrink-0">
      <DialogTitle>{label}</DialogTitle>
      <DialogDescription>{t('conversation_ui.cite.description')}</DialogDescription>
      <Picker key={JSON.stringify([spaceId,projectId])} project={projectId} space={account && !projectId ? undefined : spaceId} select={link => { insert(link); show(false) }} />
    </DialogContent>}
  </Dialog>
}

function Picker({project,space,select}: {project?:string|null;space?:string;select:(url:string)=>void}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [q, search] = useState('')
  const [rows, list] = useState<MyNoteRow[]>()
  const [chosen, choose] = useState<MyNoteRow>()
  const [versions, load] = useState<NoteRevision[]>()
  const [version, pick] = useState('')
  const [error, fail] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    fail(false)
    const timer = setTimeout(() => {
      if (chosen) {
        void notesApi.revisions(chosen.id, 20, { spaceId: chosen.space_id, signal }).then(items => {
          if (!signal.aborted) { load(items); pick(String(items[0]?.version ?? '')) }
        }).catch(() => { if (!signal.aborted) fail(true) })
      } else {
        const params = new URLSearchParams({ status: 'active' })
        if (q.trim()) params.set('q',q.trim())
        if (project) params.set('project',project)
        if (space) params.set('source',space)
        void notesApi.mine(params,signal).then(page => {
          if (!signal.aborted) list(page.items.filter(row => row.can_read_content !== false &&
            (!space || row.space_id === space) && (!project || row.project_id === project)))
        }).catch(() => { if (!signal.aborted) fail(true) })
      }
    },150)
    return () => { clearTimeout(timer); controller.abort() }
  },[chosen,q,space,project])
  const revision = versions?.find(v => String(v.version) === version)
  const blocks = revision?.content_json?.content
  function cite(sourceBlockId: string | null, pinned: number | null) {
    const pointer = NotePointerSchema.safeParse({spaceId:chosen?.space_id,noteId:chosen?.id,sourceBlockId,version:pinned})
    if (!pointer.success) return fail(true)
    const hash = sourceBlockId ? noteBlockHash(sourceBlockId,pinned) : pinned ? '#note-version-'+pinned : ''
    const path = spacePath(pointer.data.spaceId,'/knowledge/notes/'+pointer.data.noteId+hash)
    const label = t('conversation_ui.cite.source') + (pinned ? ' · v' + pinned : '') + (sourceBlockId ? ' · ¶' : '')
    select(`[${label}](<${path}>)`)
  }
  return <>
    {error && <p role="alert">{t('conversation_ui.cite.error')}</p>}
    {!chosen ? <>
      <Input autoFocus aria-label={t('conversation_ui.cite.search')} placeholder={t('conversation_ui.cite.search')}
        maxLength={200} value={q} onChange={e=>{ list(undefined); search(e.target.value) }} />
      <div className="max-h-72 overflow-y-auto">
        {rows?.map(row => <Button type="button" variant="ghost" className="w-full justify-start" key={row.space_id+':'+row.id}
          onClick={()=>choose(row)}><span className="truncate">{spaceLabel(row.space_id) ?? row.space_name} · {row.title}</span></Button>)}
        {rows?.length === 0 && t('conversation_ui.cite.empty')}
      </div>
    </> : <>
      <Button type="button" variant="outline" onClick={()=>{ choose(undefined); load(undefined) }}>
        <span className="truncate">‹ {chosen.title}</span>
      </Button>
      <Button type="button" onClick={()=>cite(null,null)}>{t('conversation_ui.cite.live')}</Button>
      {revision && versions && <>
        <Select overlay ariaLabel={t('conversation_ui.cite.version')} options={versions.map(v=>({value:String(v.version),label:'v'+v.version}))}
          value={version} onChange={pick} />
        <Button type="button" variant="secondary" onClick={()=>cite(null,revision.version)}>{t('conversation_ui.cite.version')}</Button>
        {Array.isArray(blocks) && blocks.map((block,index) => {
          const id = block?.attrs?.blockId
          if (typeof id !== 'string' || !Array.isArray(block.content)) return null
          const text = block.content.map((child:{text?:string})=>child.text).join('').trim()
          return text && <Button type="button" key={index} variant="ghost" className="justify-start min-w-0"
            onClick={()=>cite(id,revision.version)}><span className="truncate">¶ {text}</span></Button>
        })}
      </>}
    </>}
  </>
}
