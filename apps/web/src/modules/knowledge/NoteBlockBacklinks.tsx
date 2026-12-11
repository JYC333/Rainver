import { useEffect, useState } from 'react'
import { notesApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import type { NoteBlockBacklink } from '../../types/api'

export function NoteBlockBacklinks({ noteId, hasNoteLinks, resolvePath, onNavigate }: {
  noteId: string
  hasNoteLinks: boolean
  resolvePath?: (path: string) => string
  onNavigate?: () => void
}) {
  const { t } = useAppTranslation()
  const [state, setState] = useState<NoteBlockBacklink[] | 'failed' | null>(null)

  useEffect(() => {
    let current = true
    let request = 0
    const load = () => {
      const version = ++request
      void notesApi.blockBacklinks(noteId).then(rows => {
        if (current && request === version) setState(rows)
      }, () => {
        if (current && request === version) setState('failed')
      })
    }
    load()
    const unsubscribe = subscribeNoteChanged(load)
    return () => {
      current = false
      unsubscribe()
    }
  }, [noteId])

  if (state === null || state === 'failed') {
    return <p role="status" className="text-sm text-muted-foreground">
      {t(state === null ? 'knowledge_ui.inline_link.backlinks_loading' : 'knowledge_ui.inline_link.backlinks_failed')}
    </p>
  }
  if (!state.length && !hasNoteLinks) {
    return <p className="text-sm text-muted-foreground">{t('knowledge_ui.inline_link.backlinks_empty')}</p>
  }

  return <NoteBlockBacklinkRows rows={state} resolvePath={resolvePath} onNavigate={onNavigate} />
}

export function NoteBlockBacklinkRows({ rows, resolvePath, onNavigate }: {
  rows: NoteBlockBacklink[]
  resolvePath?: (path: string) => string
  onNavigate?: () => void
}) {
  return rows.map(row => {
    const path = `/knowledge/notes/${encodeURIComponent(row.note_id)}#note-block-${encodeURIComponent(row.block_id)}`
    return <div key={JSON.stringify([row.note_id, row.block_id])} className="text-sm">
      <SpaceLink to={resolvePath?.(path) ?? path} onClick={onNavigate} className="underline-offset-2 hover:underline">
        {row.title}
      </SpaceLink>
      <p className="line-clamp-2 break-words text-xs text-muted-foreground">{row.excerpt}</p>
    </div>
  })
}
