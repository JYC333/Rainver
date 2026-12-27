import { noteTagQuery, NoteTagSuggestions } from './NoteTagSuggestions'
import { toast } from 'sonner'
import { FileText, ListChecks, ListTree, Plus } from 'lucide-react'
import { createPortal } from 'react-dom'
import { noteBlockHash } from './noteBlockReferenceLinks'
import { forwardRef, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BranchTools, NoteBranches } from './NoteBranches'
import { NotePopover } from './NotePopover'
import { useNotePosition, type NotePositions } from './NotePosition'
import { EditorContent, useEditor } from '@tiptap/react'
import { NOTE_BLOCK_REFERENCE_NODE } from '@rainver/protocol'
import { isNoteListItem, readerNodeText, withLegacyNoteItemIds } from '@rainver/reader-document'
import { Extension, getText, getTextSerializersFromSchema } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Schema } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import StarterKit from '@tiptap/starter-kit'
import {
  Bold,
  Code,
  Italic,
  Link2,
  Pin,
  List,
  ListOrdered,
  Quote,
  Redo2,
  Strikethrough,
  Undo2,
} from 'lucide-react'
import { Button } from '../ui/button'
import { cn } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { BLOCK_ID_ATTR, BlockIds, createNoteSnapshotReader, stripEmptyBlockIds } from './blockIds'
import { InlineNoteLinkPicker, inlineNoteLinkQuery } from './InlineNoteLinkPicker'
import { noteContentExtensions } from './noteContentExtensions'
import { Select } from '../ui/select'
import { noteFileHandler, NoteMediaUploads, useNoteMedia } from './NoteMedia'
import { NoteContentFields, NoteContentToolbar, type NoteTaskConversions } from './NoteContentTools'
import './noteContent.css'
import { NoteInsertMenu, noteSlashQuery } from './NoteInsertMenu'
import { NotePointerNode } from './NotePointer'
import { NOTE_POINTER_NODE } from '@rainver/protocol'
import { NoteBlockReferenceNode, NoteBlockReferenceScope } from './NoteBlockReference'
import { NoteQueryNode } from './NoteQuery'
import { ReadingExcerptNode, ReadingExcerpts } from './ReadingExcerpt'
import { InsertNoteBlockReference } from './InsertNoteBlockReference'
import { NoteOutline, NoteReadingTools } from './NoteReadingTools'
import { NoteManuscriptExport } from './NoteManuscriptExport'
import { handleNotePaste, normalizeNoteClipboardHtml } from './notePaste'
import { richTextSnapshotFromDocument } from './document'
import type { RichTextDocument, RichTextEditorHandle, RichTextEditorProps } from './types'

/** What `editor.getText()` would give for `document`, without opening it. */
function storedDocumentText(schema: Schema, document: RichTextDocument): string {
  try {
    return getText(schema.nodeFromJSON(document), { blockSeparator: '\n\n', textSerializers: getTextSerializersFromSchema(schema) })
  } catch {
    // A node this editor does not know must not hide the words around it.
    return readerNodeText(document)
  }
}

const BLOCK_VALUES = ['paragraph', 'heading-1', 'heading-2', 'heading-3'] as const
const blockHighlightKey = new PluginKey<string | null>('noteBlockHighlight')
const BlockHighlight = Extension.create({
  name: 'noteBlockHighlight',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: blockHighlightKey,
      state: {
        init: () => null,
        apply: (transaction, previous) => {
          const target = transaction.getMeta(blockHighlightKey)
          return target === undefined ? previous : target
        },
      },
      props: {
        decorations(state) {
          const target = blockHighlightKey.getState(state)
          if (!target) return null
          const decorations: Decoration[] = []
          state.doc.descendants((node, offset, parent) => {
            if (parent !== state.doc && !isNoteListItem(node.type.name)) return
            if (node.attrs[BLOCK_ID_ATTR] === target) {
              decorations.push(Decoration.node(offset, offset + node.nodeSize, {
                class: 'note-block-highlight',
              }))
            }
          })
          return DecorationSet.create(state.doc, decorations)
        },
      },
    })]
  },
})

export const TiptapEditorAdapter = forwardRef<RichTextEditorHandle, RichTextEditorProps & { positions?: NotePositions }>(
  function TiptapEditorAdapter({ initialContent, active = true, variant = 'default', className, onChange, targetBlockId, onCopyBlockLink, onMissingBlock, inlineNoteLinks, searchNoteTags, noteTools, onNoteLinkGesture, positions }, ref) {
    const { t } = useAppTranslation()
    const referenceScope = useContext(NoteBlockReferenceScope)
    const referenceScopeRef = useRef(referenceScope)
    referenceScopeRef.current = referenceScope
    const sourceLabel = useRef('')
    sourceLabel.current = t('knowledge_ui.note_input.source')
    const conversions = useRef<NoteTaskConversions>(new Map())
    const formulaWarning = useRef('')
    formulaWarning.current = t('knowledge_ui.note_input.long_formula_pasted')
    const reportLongFormula = () => toast.info(formulaWarning.current, { id: 'note-long-formula' })
    const plainPaste = useRef(false)
    const normalizePaste = useRef(false)
    normalizePaste.current = Boolean(noteTools && !noteTools.reading) || variant === 'notes'
    const noteEnabled = useRef(false)
    noteEnabled.current = Boolean(noteTools && !noteTools.reading)
    const [insertScope, setInsertScope] = useState<string | null>(null)
    const [dismissedSlash, setDismissedSlash] = useState<string | null>(null)
    const [composing, setComposing] = useState(false)
    const [dismissedLink, setDismissedLink] = useState<string | null>(null)
    const [selecting, setSelecting] = useState(false)
    useEffect(() => {
      if (!selecting) return
      const finish = () => setSelecting(false)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('blur', finish)
      return () => {
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('blur', finish)
      }
    }, [selecting])
    const [formula, setFormula] = useState<{ node: import('@tiptap/pm/model').Node; pos: number }>()
    const [mobileTools, setMobileTools] = useState(() => window.matchMedia?.('(max-width: 767px)').matches ?? false)
    useEffect(() => {
      const query = window.matchMedia?.('(max-width: 767px)')
      if (!query) return
      const update = () => setMobileTools(query.matches)
      query.addEventListener('change', update)
      return () => query.removeEventListener('change', update)
    }, [])
    const [format, setFormat] = useState(false)
    const [renderKey, setRenderKey] = useState(0)
    const uploadRef = useRef<Parameters<typeof noteFileHandler>[0]>(undefined)
    const readSnapshot = useMemo(createNoteSnapshotReader, [])
    const prepared = useMemo(() => withLegacyNoteItemIds(initialContent), [initialContent])
    const initialContentKey = useMemo(() => JSON.stringify(prepared), [prepared])
    const extensions = useMemo(
      () => {
        const clipboardSpaceId = () => {
          const scope = referenceScopeRef.current
          return scope?.isCurrent() ? scope.spaceId : undefined
        }
        return [StarterKit.configure({ trailingNode: false, heading: { levels: [1, 2, 3] }, dropcursor: { color: 'var(--ring)', width: 2 } }), BlockIds, BlockHighlight, ...noteContentExtensions({ onFormulaClick: (node, pos) => setFormula({ node, pos }) }), ...(noteTools ? [NoteBranches, noteFileHandler((...args) => uploadRef.current?.(...args))] : []),
          NotePointerNode, NoteQueryNode.configure({ clipboardSpaceId }), NoteBlockReferenceNode.configure({ clipboardSpaceId }), ReadingExcerptNode]
      },
      [],
    )

    // Keep the latest onChange without recreating the editor, and suppress the
    // update that fires while we apply content programmatically (load/reset).
    const onChangeRef = useRef(onChange)
    onChangeRef.current = onChange
    const applyingExternal = useRef(false)
    const noteLinkGesture = useRef(onNoteLinkGesture)
    noteLinkGesture.current = onNoteLinkGesture

    const editor = useEditor({
      extensions,
      content: prepared,
      editorProps: {
        handleClick: (_view, _pos, event) => noteLinkGesture.current?.(event) ?? false,
        // A click on a block without a cursor of its own selects it, but the browser puts its cursor into the text after
        // it. The editor corrects that with a new selection only, so not for the first block of a Note just opened.
        handleClickOn: (view, _pos, _node, nodePos, _event, direct) => {
          const { selection } = view.state
          if (direct && selection instanceof NodeSelection && selection.from === nodePos) view.focus()
          return false
        },
        handleDOMEvents: {
          mousedown: (view, event) => {
            // Preserve the writing caret while following an internal link.
            if (!view.hasFocus() || !noteLinkGesture.current?.(event)) return false
            event.preventDefault()
            return true
          },
          paste: () => {
            // ProseMirror shares its clipboard parser with drops. A drop
            // into a code block can set this flag without running handlePaste.
            plainPaste.current = false
            return false
          },
        },
        transformPastedHTML: html => normalizePaste.current ? normalizeNoteClipboardHtml(html, reportLongFormula) : html,
        transformPastedText: (text, plain) => {
          plainPaste.current = plain
          return text
        },
        handlePaste: (view, event, slice) => {
          const plain = plainPaste.current
          plainPaste.current = false
          if (!noteEnabled.current) return false
          const html = event.clipboardData?.getData('text/html') ?? ''
          const spreadsheet = event.clipboardData?.files.length && /<table(?:\s|>)/i.test(html)
          return (!event.clipboardData?.files.length || Boolean(spreadsheet)) &&
            handleNotePaste(view, event, sourceLabel.current, plain ? slice : null, Boolean(spreadsheet), reportLongFormula)
        },
        attributes: {
          class: 'rich-text-editor-surface',
        },
      },
      onSelectionUpdate: () => setRenderKey(key => key + 1),
      onTransaction: () => setRenderKey(key => key + 1),
      onUpdate: () => {
        if (applyingExternal.current) return
        onChangeRef.current?.()
      },
    })

    // Depend on `initialContentKey`, not `initialContent`. `initialContent`
    // is a fresh object reference on every parent re-render, even when the
    // content has not changed. Depending on it resets the live document and
    // discards what the user is mid-typing on any unrelated re-render.
    //
    // Even with that guard, a caller that re-confirms "what's already on
    // screen" after its own save (e.g. re-deriving `initialContent` from the
    // document it just captured via `getSnapshot`) still produces a new
    // `initialContentKey` — same content, but a real value change. Calling
    // `setContent` in that case is a no-op content-wise but still resets the
    // cursor/selection to the document start, which reads as "every save
    // knocks me to the bottom of the note." So compare against what the
    // editor is *actually* showing right now and skip the reset entirely
    // when it already matches — `setContent` should only ever run for a
    // genuinely different document (an external edit landing, or switching
    // documents).
    useEffect(() => {
      if (!editor) return
      // Compared after the same strip the snapshot applies, or a server
      // document without the key would never match the editor's identical one
      // and every load would reset the cursor.
      if (JSON.stringify(stripEmptyBlockIds(editor.getJSON())) === initialContentKey) return
      applyingExternal.current = true
      editor.commands.setContent(prepared)
      applyingExternal.current = false
      // initialContentKey stands in for initialContent: an equal document in a new object must not reset the cursor.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor, initialContentKey])

    const media = useNoteMedia(editor, uploadRef)
    useNotePosition(editor, positions, noteTools?.scope, targetBlockId)
    const reading = noteTools?.reading ?? false
    useEffect(() => {
      if (editor && editor.isEditable === reading) editor.setEditable(!reading, false)
    }, [editor, reading])

    useEffect(() => {
      if (!editor) return
      const targetId = targetBlockId ?? null
      if (blockHighlightKey.getState(editor.state) !== targetId) {
        editor.view.dispatch(editor.state.tr.setMeta(blockHighlightKey, targetId))
      }
      if (!targetId) return
      let target: HTMLElement | undefined
      editor.state.doc.descendants((node, offset, parent) => {
        if (parent !== editor.state.doc && !isNoteListItem(node.type.name)) return
        if (node.attrs[BLOCK_ID_ATTR] !== targetId) return
        const element = editor.view.nodeDOM(offset)
        if (element instanceof HTMLElement) target = element
      })
      if (!target) {
        onMissingBlock?.()
        return
      }
      target.scrollIntoView({ block: 'center' })
      const timer = setTimeout(() => {
        if (!editor.isDestroyed && blockHighlightKey.getState(editor.state) === targetId) {
          editor.view.dispatch(editor.state.tr.setMeta(blockHighlightKey, null))
        }
      }, 3000)
      return () => clearTimeout(timer)
    }, [editor, noteTools?.scope, onMissingBlock, targetBlockId])

    useImperativeHandle(
      ref,
      () => ({
        // Stripped on the way out, so the `blockId: null` a global attribute
        // leaves on nested paragraphs never reaches the server or a revision.
        getSnapshot: () => richTextSnapshotFromDocument(
          editor ? readSnapshot(editor.state.doc) : stripEmptyBlockIds(initialContent),
        ),
        getPlainText: document => !document ? editor?.getText() ?? ''
          : editor ? storedDocumentText(editor.schema, document) : readerNodeText(document),
        focus: options => {
          editor?.commands.focus(undefined, options)
        },
      }),
      [editor, initialContent],
    )

    const isPage = variant === 'page'
    const slash = editor && noteTools && !reading && !composing && !editor.view.composing && noteSlashQuery(editor)
    const slashKey = slash ? JSON.stringify([noteTools?.scope, slash.from, slash.trigger, slash.query]) : null
    useEffect(() => {
      if (!slashKey) setDismissedSlash(null)
    }, [slashKey])

    const showSlash = slash && slashKey !== dismissedSlash
    const showInsert = active && noteTools && !reading && !composing && (showSlash || insertScope === noteTools.scope)
    const closeInsert = () => {
      setInsertScope(null)
      setDismissedSlash(slashKey)
    }
    const match = !reading && !composing && !showInsert && inlineNoteLinks && editor && inlineNoteLinkQuery(editor)
    const matchKey = match && JSON.stringify([inlineNoteLinks?.scope, match.trigger, match.from, match.query])
    const [dismissedTag, setDismissedTag] = useState('')
    const tagMatch = active && editor && searchNoteTags && !reading && !composing && !showInsert && !match ? noteTagQuery(editor) : null
    const tagKey = tagMatch ? JSON.stringify([tagMatch.from, tagMatch.query]) : ''
    const showTags = tagMatch && tagKey !== dismissedTag
    useEffect(() => { if (!tagKey) setDismissedTag('') }, [tagKey])
    const showInlineLinks = active && inlineNoteLinks && match && matchKey && matchKey !== dismissedLink

    useEffect(() => {
      setDismissedLink(null)
    }, [matchKey])

    if (!editor) {
      return (
        <div
          className={cn(
            isPage ? 'min-h-[60vh]' : 'rounded-md border border-border bg-input min-h-72',
            className,
          )}
        />
      )
    }

    const formatting = format || Boolean(noteTools?.quiet && mobileTools)
    const floating = noteTools && active && !reading && !showInsert && !showInlineLinks && !composing && !editor.view.composing && !selecting
    const tableActive = editor.isActive('table')
    const contextActive = tableActive || editor.isActive('image') || editor.isActive('taskItem')
    const formatSelection = floating && !formatting && editor.isFocused && editor.state.selection instanceof TextSelection && !editor.state.selection.empty &&
      Boolean(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to).trim())
    const contextTools = floating && (formatSelection || contextActive) && (formatSelection
      ? <TiptapToolbar editor={editor} renderKey={renderKey} variant={variant} />
      : <NoteContentToolbar key={`context-${noteTools.scope}`} editor={editor} conversions={conversions.current} currentScope={() => referenceScopeRef.current} />)
    const quiet = Boolean(noteTools?.quiet) && !reading
    const line = editor.state.selection.$from
    const emptyLine = quiet && !mobileTools && floating && editor.isFocused && editor.state.selection.empty
      && line.depth === 1 && line.parent.type.name === 'paragraph' && !line.parent.content.size
    const mode = noteTools?.displayMode ?? noteTools?.defaultDisplayMode ?? 'document'
    const ModeIcon = mode === 'outline' ? ListTree : FileText

    return (
      <div
        data-note-display={noteTools ? mode : undefined}
        onPointerDownCapture={event => {
          if (noteTools && editor.view.dom.contains(event.target as Node)) setSelecting(true)
        }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDownCapture={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || editor.view.composing) return
          if (showInsert && (editor.view.dom.contains(event.target as Node)
            || (event.target as HTMLElement).closest('[data-note-insert-control], [data-note-insert-options]'))) {
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-note-insert-options] button'))
            const index = buttons.indexOf(event.target as HTMLButtonElement)
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              closeInsert()
              editor.commands.focus()
            } else if (buttons.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              const active = index < 0 && showSlash ? 0 : index
              const next = event.key === 'ArrowDown' ? active + 1 : Math.max(active, 0) - 1
              buttons[(next + buttons.length) % buttons.length]?.focus()
            } else if (event.key === 'Enter' && index === -1 && showSlash && buttons.length && editor.view.dom.contains(event.target as Node)) {
              event.preventDefault()
              buttons[0].click()
            }
            return
          }
          if (showTags) {
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-note-tag-suggestions] button'))
            const index = buttons.indexOf(event.target as HTMLButtonElement)
            if (event.key === 'Escape') {
              event.preventDefault()
              setDismissedTag(tagKey)
              editor.commands.focus()
            } else if (buttons.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
            } else if (buttons.length && event.key === 'Enter' && index < 0) {
              event.preventDefault()
              buttons[0]?.click()
            }
          }
          if (!showInlineLinks) return
          const inEditor = editor.view.dom.contains(event.target as Node)
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-inline-note-results] button'))
          const index = buttons.indexOf(event.target as HTMLButtonElement)
          if (buttons.length && (inEditor || index >= 0)) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const next = event.key === 'ArrowDown' ? index + 1 : (index < 0 ? -1 : index - 1)
              buttons[(next + buttons.length) % buttons.length].focus()
            }
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setDismissedLink(matchKey)
            editor.commands.focus()
          }
        }}
        className={cn(
          'rich-text-editor',
          isPage
            ? 'rich-text-page relative flex flex-col'
            : 'rounded-md border border-border bg-input overflow-hidden',
          className,
        )}
      >
        {(!quiet || mobileTools) && <div data-note-tools="" className={isPage ? 'sticky top-0 z-20 flex flex-wrap items-center gap-1 rounded-lg bg-muted/95 px-1 py-1 backdrop-blur' : undefined}>
          {quiet && <Button type="button" size="icon-sm" variant="ghost" data-note-insert-control aria-expanded={Boolean(showInsert)}
            aria-label={t('knowledge_ui.note_input.insert')} onMouseDown={event => event.preventDefault()}
            onClick={() => { if (showInsert) closeInsert(); else setInsertScope(noteTools!.scope) }}><Plus className="size-4" /></Button>}
          {/* What the caret is in comes first: the strip scrolls sideways on a phone. */}
          {mobileTools && contextTools}
          {noteTools && !quiet && <NoteReadingTools key={noteTools.scope} editor={editor} reading={reading}
            onReadingChange={noteTools.onReadingChange && (next => { closeInsert(); noteTools.onReadingChange?.(next) })}
            onOutlineOpen={closeInsert}
            insert={reading ? undefined : {
              open: Boolean(showInsert),
              toggle: () => { if (showInsert) closeInsert(); else setInsertScope(noteTools.scope) },
            }} />}
          {noteTools?.onDisplayModeChange && !quiet && <Select size="sm" variant="ghost"
            ariaLabel={t('knowledge_ui.note_input.display_mode')}
            value={noteTools.displayMode ?? 'inherit'}
            triggerContent={<span className="inline-flex items-center gap-1.5"><ModeIcon aria-hidden className="size-4 shrink-0" />
              <span>{t('knowledge_ui.note_input.mode_current', { mode: t(`knowledge_ui.note_input.mode_${mode}`) })}</span></span>}
            options={['inherit', 'document', 'outline'].map(value => ({ value, label: t(`knowledge_ui.note_input.mode_${value}`) }))}
            onChange={value => noteTools.onDisplayModeChange?.(value === 'outline' || value === 'document' ? value : null)}
          />}
          {reading && noteTools && <NoteManuscriptExport key={`export-${noteTools.scope}`} schema={editor.schema} openNotes={noteTools.openNotes} />}
          {noteTools && !reading && !quiet && <Button type="button" size="sm" variant="ghost" aria-expanded={format}
            onClick={() => setFormat(!format)}>{t('knowledge_ui.desk.format')}</Button>}
          {!reading && <TiptapToolbar compact={!!noteTools && !formatting} editor={editor} renderKey={renderKey} variant={variant} onCopyBlockLink={onCopyBlockLink}>
            {noteTools && <InsertNoteBlockReference key={noteTools.scope} editor={editor} />}
          </TiptapToolbar>}
        </div>}
        {noteTools?.outlineSlot && createPortal(<NoteOutline editor={editor} reading={reading} onJump={noteTools.onOutlineJump} />, noteTools.outlineSlot)}
        {emptyLine && <EmptyLineInsert editor={editor} open={() => setInsertScope(noteTools!.scope)} />}
        {formula && !reading && editor.isEditable && <NoteContentFields
          choice={formula.node.type.name === 'blockMath' ? 'formula' : 'inline_formula'}
          initialValue={formula.node.attrs.latex}
          onCancel={() => setFormula(undefined)}
          onInsert={latex => {
            if (editor.state.doc.nodeAt(formula.pos) === formula.node) {
              editor.view.dispatch(editor.state.tr.setNodeAttribute(formula.pos, 'latex', latex))
            }
            setFormula(undefined)
          }} />}
        {!mobileTools && contextTools &&
          <NotePopover editor={editor} above wide={!formatSelection} table={tableActive}>{contextTools}</NotePopover>}
        {showTags && searchNoteTags && <NotePopover editor={editor}>
          <NoteTagSuggestions editor={editor} query={tagMatch} search={searchNoteTags} close={() => setDismissedTag(tagKey)} />
        </NotePopover>}
        {(showInsert || showInlineLinks) && <NotePopover editor={editor}>
            {showInsert && <NoteInsertMenu editor={editor} slash={showSlash ? slash : null} onClose={closeInsert} onUpload={media.add} />}
            {showInlineLinks && (
              <InlineNoteLinkPicker
                key={matchKey}
                query={match.query}
                search={inlineNoteLinks.search}
                blocksOnly={match.trigger === '(('}
                loadBlocks={inlineNoteLinks.loadBlocks}
                onChooseSource={() => editor.view.focus()}
                onDismiss={() => {
                  setDismissedLink(matchKey)
                  editor.commands.focus()
                }}
                onSelect={(item, block) => {
                  const current = inlineNoteLinkQuery(editor)
                  if (current?.from !== match.from || current.trigger !== match.trigger || current.query !== match.query
                    || (referenceScope && !referenceScope.isCurrent())) return
                  if (item.spaceId) {
                    const version = block?.version ?? item.version
                    if (item.pinned && !version) return
                    editor.chain().focus().command(({ tr }) => { closeHistory(tr); return true })
                      .insertContentAt({ from: current.from, to: current.to }, {
                        type: NOTE_POINTER_NODE, attrs: { noteId: item.id, spaceId: item.spaceId,
                          sourceBlockId: block?.sourceBlockId ?? null, version: item.pinned ? version : null },
                      }).run()
                    return
                  }
                  if (block && match.trigger !== '((') {
                    const href = item.href + noteBlockHash(block.sourceBlockId)
                    editor.chain().focus().insertContentAt({ from: current.from, to: current.to },
                      [{ type: 'text', text: block.label, marks: [{ type: 'link', attrs: { href, target: '_self' } }] },
                       { type: 'text', text: ' ' }]).run()
                    return
                  }
                  if (block) {
                    const { $from } = editor.state.selection
                    const reference = { type: NOTE_BLOCK_REFERENCE_NODE, attrs: {
                      noteId: item.id, sourceBlockId: block.sourceBlockId, version: null,
                    } }
                    const chain = editor.chain().focus().command(({ tr }) => { closeHistory(tr); return true })
                    if ($from.depth === 1 && $from.parent.type.name === 'paragraph'
                      && current.from === $from.start() && current.to === $from.end()) {
                      chain.insertContentAt({ from: $from.before(), to: $from.after() }, reference).run()
                    } else {
                      const after = $from.after(1) - (current.to - current.from)
                      chain.deleteRange({ from: current.from, to: current.to }).insertContentAt(after, reference).run()
                    }
                    return
                  }
                  editor.chain().focus().insertContentAt(
                    { from: current.from, to: current.to },
                    [
                      { type: 'text', text: item.label, marks: [{ type: 'link', attrs: { href: item.href, target: '_self' } }] },
                      { type: 'text', text: ' ' },
                    ],
                  ).run()
                }}
              />
            )}
        </NotePopover>}
        {noteTools && <BranchTools key={noteTools.scope} scope={noteTools.scope} target={targetBlockId} editor={editor} copy={onCopyBlockLink} outline={mode === 'outline'} />}
        {noteTools && <NoteMediaUploads media={media} />}
        <ReadingExcerpts><EditorContent
          editor={editor}
          className={cn(
            'rich-text-editor-content',
            reading && 'reader-tiptap-root select-text break-words',
            isPage && noteTools ? 'min-h-40' : isPage ? 'flex-1 min-h-[60vh]' : variant === 'notes' ? 'min-h-[22rem]' : 'min-h-64',
          )}
        /></ReadingExcerpts>
      </div>
    )
  },
)

/** At the caret of an empty line: the way to everything that can be put there, for a hand on the mouse. */
function EmptyLineInsert({ editor, open }: { editor: NonNullable<ReturnType<typeof useEditor>>; open: () => void }) {
  const { t } = useAppTranslation()
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = ref.current, frame = button?.offsetParent?.getBoundingClientRect()
    if (!button || !frame) return
    const caret = editor.view.coordsAtPos(editor.state.selection.from)
    button.style.top = (caret.top + caret.bottom - button.offsetHeight) / 2 - frame.top + 'px'
    button.style.left = caret.left - frame.left + 8 + 'px'
  })
  return <button ref={ref} type="button" data-note-insert-control onMouseDown={event => event.preventDefault()} onClick={open}
    className="absolute z-10 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
    <Plus className="size-4" />{t('knowledge_ui.note_input.insert_hint')}
  </button>
}

interface TiptapToolbarProps {
  compact?: boolean
  editor: NonNullable<ReturnType<typeof useEditor>>
  renderKey: number
  variant?: RichTextEditorProps['variant']
  onCopyBlockLink?: RichTextEditorProps['onCopyBlockLink']
  children?: ReactNode
}

function TiptapToolbar({ compact, editor, renderKey, variant, onCopyBlockLink, children }: TiptapToolbarProps) {
  void renderKey
  const { t } = useAppTranslation()
  const isPage = variant === 'page'
  const { $from } = editor.state.selection
  let selectedBlock = $from.depth > 0 ? $from.node(1) : $from.nodeAfter
  for (let depth = $from.depth; depth > 1; depth -= 1) {
    const node = $from.node(depth)
    if (!isNoteListItem(node.type.name)) continue
    selectedBlock = node
    break
  }
  const blockId: unknown = selectedBlock?.attrs[BLOCK_ID_ATTR]
  const blockOptions = BLOCK_VALUES.map(value => ({ value, label: t(`core_ui.editor.block.${value.replace('-', '_')}`) }))

  function activeBlock() {
    if (editor.isActive('heading', { level: 1 })) return 'heading-1'
    if (editor.isActive('heading', { level: 2 })) return 'heading-2'
    if (editor.isActive('heading', { level: 3 })) return 'heading-3'
    return 'paragraph'
  }

  function setBlock(value: string) {
    if (value === activeBlock()) return
    if (value === 'paragraph') {
      editor.chain().focus().setParagraph().run()
      return
    }
    const level = Number(value.replace('heading-', '')) as 1 | 2 | 3
    editor.chain().focus().toggleHeading({ level }).run()
  }

  return (
    <div
      className={cn(
        isPage ? 'contents' : 'flex flex-wrap items-center gap-1 border-b border-border bg-card/70 px-2 py-1.5',
      )}
    >
      {!compact && <>
      <Select
        value={activeBlock()}
        onChange={setBlock}
        options={blockOptions}
        size="sm"
        className="w-32"
      />
      <ToolbarButton label={t('core_ui.editor.bold')} active={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}>
        <Bold className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label={t('core_ui.editor.italic')} active={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()}>
        <Italic className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label={t('core_ui.editor.strike')} active={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()}>
        <Strikethrough className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label={t('core_ui.editor.bullet_list')} active={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()}>
        <List className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label={t('core_ui.editor.ordered_list')} active={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
        <ListOrdered className="size-3.5" />
      </ToolbarButton>
      {editor.schema.nodes.taskList && <ToolbarButton label={t('knowledge_ui.note_input.todo')} active={editor.isActive('taskList')} onClick={() => editor.chain().focus().toggleList('taskList', 'taskItem').run()}>
        <ListChecks className="size-3.5" />
      </ToolbarButton>}
      <ToolbarButton label={t('core_ui.editor.blockquote')} active={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
        <Quote className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label={t('core_ui.editor.code')} active={editor.isActive('code')} onClick={() => editor.chain().focus().toggleCode().run()}>
        <Code className="size-3.5" />
      </ToolbarButton>
      <div className="mx-1 h-5 w-px bg-border" />
      <ToolbarButton label={t('core_ui.editor.undo')} disabled={!editor.can().undo()} onClick={() => editor.chain().focus().undo().run()}>
        <Undo2 className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label={t('core_ui.editor.redo')} disabled={!editor.can().redo()} onClick={() => editor.chain().focus().redo().run()}>
        <Redo2 className="size-3.5" />
      </ToolbarButton>
      </>}
      {onCopyBlockLink && (
        <ToolbarButton
          label={t('knowledge_ui.block_link.copy')}
          disabled={typeof blockId !== 'string'}
          onClick={() => { if (typeof blockId === 'string') onCopyBlockLink(blockId) }}
        >
          <Link2 className="size-3.5" />
        </ToolbarButton>
      )}
      {onCopyBlockLink && (
        <ToolbarButton
          label={t('knowledge_ui.block_reference.copy_pinned')}
          disabled={typeof blockId !== 'string'}
          onClick={() => { if (typeof blockId === 'string') onCopyBlockLink(blockId, true) }}
        >
          <Pin className="size-3.5" />
        </ToolbarButton>
      )}
      {children}
    </div>
  )
}

function ToolbarButton({
  label,
  active = false,
  disabled = false,
  onClick,
  children,
}: {
  label: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? 'secondary' : 'ghost'}
      className="h-7 w-7 px-0"
      onMouseDown={event => event.preventDefault()}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      {children}
    </Button>
  )
}
