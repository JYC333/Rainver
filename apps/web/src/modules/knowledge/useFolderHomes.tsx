import { useRef, useState } from 'react'
import { toast } from 'sonner'
import type { MyNoteRow, MyNotesFolder, MyNotesOrganizer, MyNoteTarget } from '@rainver/protocol'
import { ApiRequestError, notesApi, notesCollectionsApi } from '../../api/client'
import { noteMetadataApi } from '../../api/noteMetadata'
import { emptyRichTextDocument, richTextSnapshotFromDocument } from '../../components/editor/document'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { noteDraftKey, readNoteDraft } from './noteDraft'
import type { NotesView } from './NotesOrganizer'
import { folderOf, isPlace, placeFolders, placeName, placeOf, projectRoot, type NotesPlace } from './notesPlaces'

type Ask = { kind: 'home'; place: NotesPlace } | { kind: 'convert'; note: MyNoteRow; parent: MyNotesFolder | undefined }

/** Beginning a folder's home, and turning a note into a folder to write under it. */
export function useFolderHomes({ userId, catalog, view, current, refresh, enter, open, closeTab, create }: {
  userId: string; catalog: MyNotesOrganizer; view: NotesView
  /** Whether the page still belongs to the same session. */
  current: () => boolean
  refresh: () => Promise<MyNotesOrganizer | undefined>
  enter: (place: NotesPlace) => void
  open: (note: MyNoteTarget & { title?: string }) => void
  closeTab: (id: string) => void
  /** A new note in this folder, which it opens. */
  create: (folder: MyNotesFolder) => Promise<MyNoteTarget | undefined>
}) {
  const { t } = useAppTranslation()
  const [ask, setAsk] = useState<Ask | null>(null)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)

  async function attempt(run: () => Promise<void>) {
    if (running.current) return
    running.current = true
    setBusy(true)
    try { await run() }
    catch (error) {
      if (current()) toast.error(error instanceof ApiRequestError && error.code === 'folder_home_exists' ? t('knowledge_ui.workbench.homeTaken') : errMsg(error))
    } finally { running.current = false; setBusy(false) }
  }

  const begin = (place: NotesPlace) => attempt(async () => {
    const folder = folderOf(catalog, place)
    const project = place.kind === 'project' ? catalog.projects.find(row => row.id === place.project) : undefined
    const space = folder?.space_id ?? project?.space_id
    if (!space) return
    const title = (folder ? placeName(catalog, folder) : project?.name) || t('knowledge_ui.mine.untitled')
    const note = await notesApi.createHome(space, {
      title, ...richTextSnapshotFromDocument(emptyRichTextDocument()),
      ...(folder && { collection_id: folder.id }), ...(project && { primary_project_id: project.id }),
    }, crypto.randomUUID(), new AbortController().signal)
    if (!current()) return
    setAsk(null)
    await refresh()
    if (current()) open({ id: note.id, space_id: note.space_id, title })
  })

  /** The folder a note is made a folder in: where it is looked at, else the first it is filed in. */
  async function parentOf(note: MyNoteRow) {
    const all = placeFolders(catalog).filter(row => row.id !== catalog.inbox?.id && row.space_id === note.space_id && row.project_id === note.project_id)
    const found = (id?: string) => all.find(row => row.id === id)
    if (found(note.folder_id)) return found(note.folder_id)
    const here = isPlace(view) ? found(folderOf(catalog, view)?.id) : undefined
    const { placements = [] } = await notesApi.get(note.id, { spaceId: note.space_id })
    const filed = placements.flatMap(item => found(item.collection_id) ?? [])
    if (here && filed.includes(here)) return here
    // A personal folder may hold a note by the person's own list only.
    if (here && view.kind === 'personal') {
      const page = await notesApi.mine(new URLSearchParams({ starred: note.id, personal_folder: here.id }))
      if (page.items.length) return here
    }
    return filed[0] ?? (note.project_id ? projectRoot(catalog, note.project_id) : undefined)
  }

  async function untouched(made: MyNoteTarget) {
    const [row, metadata] = await Promise.all([notesApi.get(made.id, { spaceId: made.space_id }), noteMetadataApi.get(made.space_id, made.id)])
    // Read last: an edit is in the draft from its first key until the server has it as another version.
    return row.version === 1 && !row.plain_text?.trim() && !metadata.type_id && !metadata.tags.length &&
      !Object.keys(metadata.values).length && !readNoteDraft(noteDraftKey(userId, made.space_id, made.id))
  }

  const convert = (note: MyNoteRow, parent: MyNotesFolder | undefined) => attempt(async () => {
    const back = view
    const name = note.title.trim().slice(0, 256).trim() || t('knowledge_ui.mine.untitled')
    const made = await notesCollectionsApi.fromNote(note.space_id, note.id, name, parent?.id ?? null)
    if (!current()) return
    setAsk(null)
    const fresh = await refresh()
    const folder = fresh && placeFolders(fresh).find(row => row.id === made.id)
    if (!current() || !folder) return
    enter(placeOf(fresh, folder))
    const child = await create(folder)
    if (!current()) return
    toast.success(t('knowledge_ui.workbench.becameFolder', { name }), { duration: 12_000, action: { label: t('knowledge_ui.workbench.undo'), onClick: () => void attempt(async () => {
      await notesCollectionsApi.dissolve(note.space_id, folder.id)
      // The new note goes too if it is still as it was made. Else it stays, now beside the first.
      if (child && await untouched(child).catch(() => false)) {
        await notesApi.trashReceipt(child.id, undefined, { spaceId: child.space_id })
        closeTab(child.id)
      }
      if (!current()) return
      const now = await refresh()
      if (!current()) return
      if (isPlace(back) && now && (folderOf(now, back) || back.kind === 'project')) enter(back)
      open({ id: note.id, space_id: note.space_id, title: note.title })
    }) } })
  })

  return {
    busy,
    write: (place: NotesPlace) => { if (place.kind === 'project') setAsk({ kind: 'home', place }); else void begin(place) },
    newSubnote: (note: MyNoteRow) => {
      const home = placeFolders(catalog).find(row => row.home_note_id === note.id)
      if (home) { enter(placeOf(catalog, home)); void create(home); return }
      void (async () => {
        let parent: MyNotesFolder | undefined
        await attempt(async () => { parent = await parentOf(note) })
        if (!current()) return
        // Others see the names of a shared Space's folders, so the title of a note kept from them is not made one unasked.
        if (note.space_id !== catalog.personal_space_id && note.visibility !== 'space_shared') setAsk({ kind: 'convert', note, parent })
        else await convert(note, parent)
      })()
    },
    dialog: <Dialog open={Boolean(ask)} onOpenChange={value => { if (!value && !busy) setAsk(null) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(ask?.kind === 'convert' ? 'knowledge_ui.workbench.convertTitle' : 'knowledge_ui.workbench.homeTitle')}</DialogTitle>
          <DialogDescription>{ask?.kind === 'convert' ? t('knowledge_ui.workbench.convertPrivate', { name: ask.note.title }) : t('knowledge_ui.workbench.homeShared')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setAsk(null)}>{t('knowledge_ui.workbench.cancel')}</Button>
          <Button disabled={busy} onClick={() => { if (ask?.kind === 'convert') void convert(ask.note, ask.parent); else if (ask) void begin(ask.place) }}>
            {t(ask?.kind === 'convert' ? 'knowledge_ui.workbench.convertConfirm' : 'knowledge_ui.workbench.startHome')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>,
  }
}
