import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { ItemDeletion } from '@rainver/protocol'
import { sourcesApi } from '../../api/client'
import { fileStorageApi } from '../../api/fileStorage'
import { filePlaceText, removalFailure } from '../../components/file/fileWords'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'

/** How each list on screen is read again: an undo may come when the person is at another one than they deleted from. */
const lists = new Set<() => unknown>()
const refreshLists = () => Promise.allSettled([...lists].map(refresh => refresh()))
/** The messages that still offer an undo. They name what was deleted, so they end with the session. */
const undoable = new Set<string | number>()
registerInMemoryResidue(() => {
  for (const message of undoable) toast.dismiss(message)
  undoable.clear()
})

/** Has this list read again after an item was deleted or came back. */
export function useRefreshAfterDeletion(refresh: () => unknown): void {
  const latest = useRef(refresh)
  useLayoutEffect(() => { latest.current = refresh })
  useEffect(() => {
    const again = () => latest.current()
    lists.add(again)
    return () => { lists.delete(again) }
  }, [])
}

/**
 * Deletes one item of a list after a question, and offers to bring it back. Renders nothing unless the server says that
 * this person may delete it (`deletion`). The list calls `useRefreshAfterDeletion`.
 */
export function DeleteItem({ id, title, spaceId, deletion }: { id: string; title: string; spaceId: string; deletion: ItemDeletion | null | undefined }) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!deletion) return null
  const { kind, project_name: project } = deletion
  // A saved page may have its whole address for a title. The question and the messages need only tell which it is.
  const letters = [...title], name = letters.length > 100 ? `${letters.slice(0, 99).join('')}…` : title

  /** Tells what happened, and how it is brought back. A file that another place still shows is not in the recycle bin to come back from. */
  async function takeAway(): Promise<{ text: string; restore?: (key: string) => Promise<unknown> }> {
    if (kind === 'page') {
      await sourcesApi.removeItem(spaceId, id, crypto.randomUUID())
      return { text: t('reading.pageDeleted', { title: name }), restore: key => sourcesApi.restoreItem(spaceId, id, key) }
    }
    const { file_id, trashed, kept } = await fileStorageApi.removeFrom(spaceId, { kind: 'source_item', id }, crypto.randomUUID())
    return trashed
      ? { text: t('file_storage.deleted', { title: name }), restore: key => fileStorageApi.restore(spaceId, file_id, key) }
      : { text: t('file_storage.removed_kept', { places: kept.map(place => filePlaceText(t, place)).join(', ') }) }
  }

  async function remove() {
    const epoch = sessionEpoch()
    setBusy(true)
    try {
      const { text, restore } = await takeAway()
      if (epoch !== sessionEpoch()) return
      if (restore) offerUndo(text, restore)
      else toast.success(text)
    } catch (error) {
      if (epoch !== sessionEpoch()) return
      toast.error(removalFailure(t, error).text)
    }
    await refreshLists()
    setBusy(false)
  }

  /** Stays until it is used or closed: a saved page has no other way back. */
  function offerUndo(text: string, restore: (key: string) => Promise<unknown>) {
    const epoch = sessionEpoch(), key = crypto.randomUUID()
    let running = false
    const message = toast.success(text, {
      duration: Infinity, closeButton: true, onDismiss: () => { undoable.delete(message) },
      action: { label: t('reading.undo'), onClick: event => {
        event.preventDefault()
        if (!running) void undo()
      } },
    })
    undoable.add(message)
    async function undo() {
      running = true
      let over = true
      try {
        await restore(key)
        if (epoch !== sessionEpoch()) return
        toast.success(t('file_storage.restored', { title: name }))
      } catch (error) {
        if (epoch !== sessionEpoch()) return
        const failure = removalFailure(t, error)
        toast.error(failure.text)
        over = failure.final
      }
      if (over) toast.dismiss(message)
      else running = false
      await refreshLists()
    }
  }

  const what = t(kind === 'page' ? 'reading.deletePage' : 'reading.deleteFile')
  return <>
    <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={t('file_storage.delete_named', { title })} onClick={() => setOpen(true)}>
      <Trash2 className="size-3.5" />{t('file_storage.delete')}
    </Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} onConfirm={() => void remove()} title={t('file_storage.delete_title', { title: name })}
      description={project === null ? what : t('reading.deleteShared', { project, rest: what })} confirmLabel={t('file_storage.delete')} />
  </>
}
