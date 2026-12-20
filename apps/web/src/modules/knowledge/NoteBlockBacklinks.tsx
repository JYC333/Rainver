import { useEffect, useState } from 'react'
import type { MyNoteCitation } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import type { NoteBlockBacklink } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { LayoutGrid, List } from 'lucide-react'
import { Card } from '../../components/ui/card'

export function NoteBlockBacklinks({ noteId, hasNoteLinks, resolvePath, spaceId, active = true }: {
  active?: boolean
  noteId: string
  spaceId?: string
  hasNoteLinks: boolean
  resolvePath?: (path: string) => string
}) {
  const [state, setState] = useState<NoteBlockBacklink[] | 'failed' | null>(null)

  useEffect(() => {
    if (!active) return
    let current = true
    let request = 0
    const load = () => {
      const version = ++request
      const response = spaceId ? notesApi.blockBacklinks(noteId, { spaceId }) : notesApi.blockBacklinks(noteId)
      void response.then(rows => {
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
  }, [noteId, spaceId, active])

  return <BacklinkList state={state} hasNoteLinks={hasNoteLinks} resolvePath={resolvePath} />
}

export function PersonalBacklinks({ rows, hasNoteLinks }: { rows?: MyNoteCitation[] | null; hasNoteLinks: boolean }) {
  const state = rows === undefined ? null : rows === null ? 'failed' : rows.map(item => ({
    note_id: item.id, block_id: item.path, path: item.path, title: item.title, excerpt: item.space,
  }))
  return <BacklinkList state={state} hasNoteLinks={hasNoteLinks} />
}

type Backlink = NoteBlockBacklink & { path?: string }

function BacklinkList({ state, hasNoteLinks, resolvePath }: {
  state: Backlink[] | 'failed' | null; hasNoteLinks: boolean; resolvePath?: (path: string) => string
}) {
  const { t } = useAppTranslation()
  const [filter, setFilter] = useState('')
  const [grid, setGrid] = useState(false)
  if (state === null || state === 'failed') {
    return <p role="status" className="text-sm text-muted-foreground">
      {t(state === null ? 'knowledge_ui.inline_link.backlinks_loading' : 'knowledge_ui.inline_link.backlinks_failed')}
    </p>
  }
  if (!state.length && !hasNoteLinks) {
    return <p className="text-sm text-muted-foreground">{t('knowledge_ui.inline_link.backlinks_empty')}</p>
  }

  if (!state.length) return null
  const groups = new Map<string, NoteBlockBacklink[]>()
  const query = filter.trim().toLocaleLowerCase()
  for (const row of state) {
    if (!row.title.toLocaleLowerCase().includes(query) && !row.excerpt.toLocaleLowerCase().includes(query)) continue
    const rows = groups.get(row.note_id) ?? []
    rows.push(row)
    groups.set(row.note_id, rows)
  }
  return <>
    {(state.length > 1 || filter) && <div className="flex items-center gap-2">
      <Input type="search" className="h-8 min-w-0 max-w-xs" value={filter}
        placeholder={t('knowledge_ui.desk.filter')} aria-label={t('knowledge_ui.desk.filter')}
        onChange={event => setFilter(event.target.value)} />
      <span role="status" className="ml-auto text-xs text-muted-foreground">{groups.size}</span>
      <Button size="icon" variant="ghost" aria-label={t(grid ? 'knowledge_ui.desk.list' : 'knowledge_ui.desk.grid')}
        title={t(grid ? 'knowledge_ui.desk.list' : 'knowledge_ui.desk.grid')} onClick={() => setGrid(!grid)}>
        {grid ? <List className="size-4" /> : <LayoutGrid className="size-4" />}
      </Button>
    </div>}
    <div className="grid gap-2" style={grid ? { gridTemplateColumns: 'repeat(auto-fit,minmax(min(16rem,100%),1fr))' } : undefined}>
      {Array.from(groups, ([id, rows]) => <Card key={id} className="mb-0 min-w-0 p-3">
        <NoteBlockBacklinkRow row={rows[0]} resolvePath={resolvePath} query={query} />
        {rows.length > 1 && <details open={query ? true : undefined} className="mt-2 space-y-2">
          <summary className="cursor-pointer text-xs text-primary">{t('knowledge_ui.desk.expand')} (+{rows.length - 1})</summary>
          {rows.slice(1).map(row => <NoteBlockBacklinkRow key={row.block_id} row={row} query={query} resolvePath={resolvePath} />)}
        </details>}
      </Card>)}
    </div>
  </>
}

export function NoteBlockBacklinkRows({ rows, resolvePath }: {
  rows: NoteBlockBacklink[]
  resolvePath?: (path: string) => string
}) {
  return rows.map(row => <NoteBlockBacklinkRow key={JSON.stringify([row.note_id, row.block_id])} row={row} resolvePath={resolvePath} />)
}

function NoteBlockBacklinkRow({ row, resolvePath, query }: {
  query?: string
  row: Backlink
  resolvePath?: (path: string) => string
}) {
  const start = query ? row.excerpt.toLocaleLowerCase().indexOf(query) : -1
  const path = row.path ?? `/knowledge/notes/${encodeURIComponent(row.note_id)}#note-block-${encodeURIComponent(row.block_id)}`
  return <div className="text-sm">
    <SpaceLink to={resolvePath?.(path) ?? path} className="break-words font-medium underline-offset-2 hover:underline">
      {row.title}
    </SpaceLink>
    <p className="break-words text-sm leading-relaxed text-muted-foreground">{start < 0 || !query ? row.excerpt : <>
      {row.excerpt.slice(0, start)}<mark>{row.excerpt.slice(start, start + query.length)}</mark>{row.excerpt.slice(start + query.length)}
    </>}</p>
  </div>
}
