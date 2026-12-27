import { useContext, useId, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { NOTE_POINTER_NODE, NOTE_BLOCK_REFERENCE_NODE, NoteBlockReferenceSchema } from '@rainver/protocol'
import { PanelsTopLeft } from 'lucide-react'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { useAppTranslation } from '../../i18n'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { parseNoteBlockLink, personalBlockLink } from './noteBlockReferenceLinks'

export function InsertNoteBlockReference({ editor }: { editor: Editor }) {
  const { t } = useAppTranslation()
  const scope = useContext(NoteBlockReferenceScope)
  const [open, setOpen] = useState(false)
  if (!scope) return null
  return <>
    <Button type="button" size="icon" variant="ghost" className="size-7" onClick={() => setOpen(true)}
      aria-label={t('knowledge_ui.block_reference.insert')} title={t('knowledge_ui.block_reference.insert')}>
      <PanelsTopLeft className="size-3.5" />
    </Button>
    <NoteBlockReferenceDialog editor={editor} open={open} setOpen={setOpen} />
  </>
}

/** Asks for the link of a paragraph and shows that paragraph in this note. `prepare` runs right before it is put in. */
export function NoteBlockReferenceDialog({ editor, open, setOpen, prepare }: { editor: Editor; open: boolean; setOpen: (open: boolean) => void; prepare?: () => void }) {
  const { t } = useAppTranslation()
  const scope = useContext(NoteBlockReferenceScope)
  const [url, setUrl] = useState('')
  const [version, setVersion] = useState('')
  const inputId = useId()
  const [invalid, setInvalid] = useState<'link' | 'version' | null>(null)
  if (!scope) return null
  const { spaceId, isCurrent } = scope

  return <Dialog open={open} onOpenChange={next => {
    setOpen(next)
    setUrl('')
    setVersion('')
    setInvalid(null)
  }}>
    <DialogContent className="w-[calc(100%-2rem)]">
      <DialogTitle>{t('knowledge_ui.block_reference.insert')}</DialogTitle>
      <DialogDescription>{t('knowledge_ui.block_reference.instructions')}</DialogDescription>
      <form noValidate className="mt-4" onSubmit={event => {
        event.preventDefault()
        if (!isCurrent()) return
        const location = new URL(window.location.href)
        const personal = scope.personal && personalBlockLink(url.trim(), location)
        const pointer = personal || parseNoteBlockLink(url.trim(), location, spaceId)
        if (!pointer) {
          setInvalid('link')
          return
        }
        const parsed = NoteBlockReferenceSchema.safeParse({
          ...pointer, version: version ? Number(version) : pointer.version,
        })
        if ((version && !/^\d+$/.test(version)) || !parsed.success) {
          setInvalid('version')
          return
        }
        prepare?.()
        if (personal && personal.spaceId !== spaceId) {
          if (editor.commands.insertContent({ type: NOTE_POINTER_NODE, attrs: { ...parsed.data, spaceId: personal.spaceId } })) setOpen(false)
          return
        }
        const { $from } = editor.state.selection
        const position = $from.depth ? $from.after(1) : $from.pos
        if (editor.commands.insertContentAt(position, { type: NOTE_BLOCK_REFERENCE_NODE, attrs: parsed.data })) setOpen(false)
      }}>
        <Label htmlFor={inputId}>{t('knowledge_ui.block_reference.link')}</Label>
        <Input id={inputId} className="mt-1" value={url} onChange={event => {
          setUrl(event.target.value)
          setInvalid(null)
        }} aria-invalid={invalid === 'link'} autoComplete="off" required />
        {invalid === 'link' && <p className="mt-2 text-sm text-destructive" role="alert">{t('knowledge_ui.block_reference.invalid')}</p>}
        <Label htmlFor={`${inputId}-version`} className="mt-4 block">{t('knowledge_ui.block_reference.version_override')}</Label>
        <Input id={`${inputId}-version`} inputMode="numeric" autoComplete="off"
          className="mt-1" value={version} onChange={event => {
            setVersion(event.target.value)
            setInvalid(null)
          }} aria-invalid={invalid === 'version'} aria-describedby={invalid === 'version' ? `${inputId}-version-error` : undefined} />
        {invalid === 'version' && <p id={`${inputId}-version-error`} className="mt-2 text-sm text-destructive" role="alert">
          {t('knowledge_ui.block_reference.invalid_version')}
        </p>}
        <DialogFooter>
          <Button type="submit" size="sm">{t('knowledge_ui.block_reference.insert')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
