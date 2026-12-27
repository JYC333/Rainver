import { Node, mergeAttributes, type Editor, type JSONContent } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Image } from '@tiptap/extension-image'
import { FileHandler } from '@tiptap/extension-file-handler'
import { useContext, useEffect, useRef, useState } from 'react'
import { post } from '../../api/transport'
import { mediaAddress } from '../../api/fileContent'
import { useAppTranslation } from '../../i18n'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { NoteBlockReferenceScope } from './NoteBlockReference'

const safeId = /^[a-z0-9_-]{1,36}$/i
const fileKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const maxBytes = 6 * 1024 * 1024
const reference = {
  fileId: { default: null, rendered: false, parseHTML: (el: HTMLElement) => el.dataset.noteFile ?? null },
  noteId: { default: null, rendered: false, parseHTML: (el: HTMLElement) => el.dataset.noteOwner ?? null },
  spaceId: { default: null, rendered: false, parseHTML: (el: HTMLElement) => el.dataset.noteSpace ?? null },
}

export function noteMediaPath(attrs: Record<string, unknown>, inline: boolean): string | undefined {
  const { fileId, noteId, spaceId } = attrs
  if (typeof fileId !== 'string' || !fileKey.test(fileId) ||
      ![noteId, spaceId].every(value => typeof value === 'string' && safeId.test(value))) return
  return mediaAddress(`/knowledge/notes/${noteId}/attachments/${fileId}` + (inline ? '?disposition=inline' : ''), String(spaceId))
}

function data(attrs: Record<string, unknown>) {
  return { 'data-note-file': attrs.fileId, 'data-note-owner': attrs.noteId, 'data-note-space': attrs.spaceId }
}

function NoteImageView({ node }: NodeViewProps) {
  const { t } = useAppTranslation()
  const scope = useContext(NoteBlockReferenceScope)
  const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  const src = noteMediaPath(node.attrs, true)
  const label = node.attrs.alt || node.attrs.title || t('knowledge_ui.note_input.image')
  return <NodeViewWrapper as="figure" data-note-image="">
    {!online || scope?.online === false
      ? <span className="block rounded-md border border-border bg-muted p-3 text-sm text-muted-foreground">{label} · {t('knowledge_ui.note_input.image_offline')}</span>
      : src && <img src={src} alt={label} width={node.attrs.width ?? undefined} loading="lazy" />}
    {online && scope?.online !== false && node.attrs.alt && <figcaption>{node.attrs.alt}</figcaption>}
  </NodeViewWrapper>
}

export const NoteImage = Image.extend({
  addAttributes() {
    const dimensions = (name: string) => ({
      default: null,
      parseHTML: (el: HTMLElement) => {
        const value = Number(el.getAttribute(name))
        return value > 0 && Number.isFinite(value) ? Math.max(1, Math.min(16000, Math.round(value))) : null
      },
    })
    return { ...this.parent?.(), ...reference, src: { default: null, parseHTML: () => null },
      width: dimensions('width'), height: dimensions('height') }
  },
  parseHTML() { return [{ tag: 'img[data-note-file]', getAttrs: element => noteMediaPath({
    fileId: element.dataset.noteFile, noteId: element.dataset.noteOwner, spaceId: element.dataset.noteSpace,
  }, true) ? null : false }] },
  addNodeView() { return ReactNodeViewRenderer(NoteImageView) },
  renderHTML({ node, HTMLAttributes }) {
    const src = noteMediaPath(node.attrs, true)
    const alt = String(node.attrs.alt ?? '')
    if (!src) return ['span', alt]
    const width = Number(node.attrs.width)
    return ['figure', { 'data-note-image': '' }, ['img', mergeAttributes(HTMLAttributes, {
      ...data(node.attrs), src, alt, width: Number.isFinite(width) && width > 0 ? Math.min(16000, width) : null, loading: 'lazy',
    })], ...(alt ? [['figcaption', alt]] : [])]
  },
  renderText({ node }) { return String(node.attrs.alt ?? '') },
})

export const NoteAttachment = Node.create({
  name: 'noteAttachment',
  group: 'block',
  atom: true,
  addAttributes() {
    return {
      ...reference,
      name: { default: '', rendered: false, parseHTML: el => el.dataset.fileName ?? '' },
      size: { default: 0, rendered: false, parseHTML: el => Number(el.dataset.fileSize) || 0 },
    }
  },
  parseHTML() {
    return [{ tag: 'div[data-note-attachment]', getAttrs: el => {
      const { noteFile, noteOwner, noteSpace, fileName, fileSize } = el.dataset
      const size = Number(fileSize)
      return noteMediaPath({ fileId: noteFile, noteId: noteOwner, spaceId: noteSpace }, false) &&
        fileName && fileName.length <= 512 && Number.isInteger(size) && size > 0 && size <= maxBytes ? null : false
    } }]
  },
  renderHTML({ node }) {
    const { name, size } = node.attrs
    const href = noteMediaPath(node.attrs, false)
    const label = String(name)
    const bytes = Number(size)
    const sizeLabel = bytes < 1024 ? bytes + ' B' : bytes < 1024 * 1024
      ? Math.round(bytes / 1024) + ' KB' : (bytes / (1024 * 1024)).toFixed(1) + ' MB'
    return ['div', { 'data-note-attachment': '', ...data(node.attrs), 'data-file-name': name, 'data-file-size': size },
      [href ? 'a' : 'span', href ? { href, download: label } : {}, label], ['small', sizeLabel]]
  },
  renderText({ node }) { return String(node.attrs.name) },
})

type Uploaded = { id: string; name: string; size: number; image: boolean }
type Pending = { uploaded?: Uploaded; key: string; file: File; pos: number; image?: boolean; state: 'sending' | 'failed' | 'insert_failed' | 'offline' | 'too_large' }
type Upload = (editor: Editor, files: File[], pos?: number, image?: boolean) => void

export function noteFileHandler(upload: Upload) {
  return FileHandler.configure({
    onPaste: (editor, files) => upload(editor, files),
    onDrop: (editor, files, pos) => upload(editor, files, pos),
  })
}

function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.readAsDataURL(file)
  })
}

export function useNoteMedia(editor: Editor | null, uploadRef: { current?: Upload }) {
  const scope = useContext(NoteBlockReferenceScope)
  const pending = useRef(new Map<string, Pending>())
  const [items, setItems] = useState<Pending[]>([])
  const refresh = () => setItems([...pending.current.values()])
  useEffect(() => {
    if (!editor || !scope?.hostNoteId) return
    const track = ({ transaction }: { transaction: import('@tiptap/pm/state').Transaction }) => {
      if (!transaction.docChanged) return
      for (const item of pending.current.values()) item.pos = transaction.mapping.map(item.pos)
    }
    editor.on('transaction', track)
    return () => { editor.off('transaction', track); pending.current.clear() }
  }, [editor, scope?.spaceId, scope?.hostNoteId])

  async function send(target: Editor, item: Pending) {
    if (!scope?.isCurrent() || !scope.hostNoteId || target.isDestroyed || !target.isEditable) return
    if (item.file.size > maxBytes || !item.file.size) {
      item.state = 'too_large'
      refresh()
      return
    }
    if (!navigator.onLine || scope.online === false) {
      item.state = 'offline'
      refresh()
      return
    }
    item.state = 'sending'
    refresh()
    try {
      if (!item.uploaded) {
        const data = await base64(item.file)
        if (!scope.isCurrent() || pending.current.get(item.key) !== item) return
        item.uploaded = await post<Uploaded>(`/knowledge/notes/${encodeURIComponent(scope.hostNoteId)}/attachments`,
          { id: item.key, name: item.file.name, data }, { spaceId: scope.spaceId })
      }
      const media = item.uploaded
      if (!scope.isCurrent() || target.isDestroyed || !target.isEditable || pending.current.get(item.key) !== item)
        throw new Error('Note changed while uploading')
      const attrs = { fileId: media.id, noteId: scope.hostNoteId, spaceId: scope.spaceId }
      const image = item.image !== false && media.image
      const node: JSONContent = image ? { type: 'image', attrs: { ...attrs, alt: media.name } }
        : { type: 'noteAttachment', attrs: { ...attrs, name: media.name, size: media.size } }
      if (!target.commands.insertContentAt(item.pos, [node, { type: 'paragraph' }], { updateSelection: false }))
        throw new Error('The editor could not insert the attachment')
      pending.current.delete(item.key)
    } catch {
      item.state = item.uploaded ? 'insert_failed' : 'failed'
    } finally { refresh() }
  }

  function add(target: Editor, files: File[], pos = target.state.selection.to, image?: boolean) {
    if (!target.isEditable || !scope?.isCurrent()) return
    const endpoint = target.state.doc.resolve(pos)
    const at = endpoint.depth ? endpoint.after(1) : pos
    for (const file of files) {
      const item: Pending = { key: crypto.randomUUID(), file, pos: at, image, state: 'sending' }
      pending.current.set(item.key, item)
      void send(target, item)
    }
  }
  uploadRef.current = add
  return {
    items,
    retry: (item: Pending) => { if (editor) void send(editor, item) },
    remove: (item: Pending) => { pending.current.delete(item.key); refresh() },
    add: (files: File[], image: boolean) => { if (editor) add(editor, files, undefined, image) },
  }
}

export function NoteMediaUploads({ media }: { media: ReturnType<typeof useNoteMedia> }) {
  const { t } = useAppTranslation()
  if (!media.items.length) return null
  return <ul className="my-2 space-y-1 text-sm" aria-label={t('knowledge_ui.note_input.attachments')}>
    {media.items.map(item => <li key={item.key} className="flex flex-wrap items-center gap-2 break-all">
      <span>{item.file.name}</span>
      <span role="status" className="text-muted-foreground">{t(`knowledge_ui.note_input.upload_${item.state}`)}</span>
      {item.state === 'offline' || item.state === 'failed' || item.state === 'insert_failed'
        ? <Button size="sm" variant="ghost" onClick={() => media.retry(item)}>{t('knowledge_ui.note_input.upload_retry')}</Button> : null}
      <Button size="sm" variant="ghost" onClick={() => media.remove(item)}>{t('knowledge_ui.desk.remove')}</Button>
    </li>)}
  </ul>
}

export function NoteImageTools({ editor }: { editor: Editor }) {
  const { t } = useAppTranslation()
  const attrs = editor.getAttributes('image')
  return <div className="reading-touch flex shrink-0 flex-nowrap items-center gap-2 text-sm">
    <label className="flex items-center gap-2">
      {t('knowledge_ui.note_input.caption')}
      <Input value={attrs.alt ?? ''} maxLength={4000} onChange={event => editor.commands.updateAttributes('image', { alt: event.target.value })} />
    </label>
    <label className="flex items-center gap-2">
      {t('knowledge_ui.note_input.width')}
      <Input type="number" min={24} max={16000} value={attrs.width ?? ''}
        onChange={event => editor.commands.updateAttributes('image', { width: Number(event.target.value) > 0 ? Math.max(1, Math.min(16000, Math.round(Number(event.target.value)))) : null })} />
    </label>
  </div>
}
