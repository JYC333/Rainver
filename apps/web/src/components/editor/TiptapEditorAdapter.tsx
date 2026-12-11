import { forwardRef, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import { NOTE_BLOCK_REFERENCE_NODE } from '@rainver/protocol'
import { Extension } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { Plugin, PluginKey } from '@tiptap/pm/state'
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
import { Select } from '../ui/select'
import { cn } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { BLOCK_ID_ATTR, BlockIds, createNoteSnapshotReader, stripEmptyBlockIds } from './blockIds'
import { InlineNoteLinkPicker, inlineNoteLinkQuery } from './InlineNoteLinkPicker'
import { NoteInsertMenu, noteSlashQuery } from './NoteInsertMenu'
import { NoteBlockReferenceNode, NoteBlockReferenceScope } from './NoteBlockReference'
import { NoteQueryNode } from './NoteQuery'
import { InsertNoteBlockReference } from './InsertNoteBlockReference'
import { NoteReadingTools } from './NoteReadingTools'
import { NoteManuscriptExport } from './NoteManuscriptExport'
import { handleNotePaste } from './notePaste'
import { richTextSnapshotFromDocument } from './document'
import type { RichTextEditorHandle, RichTextEditorProps } from './types'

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
          state.doc.forEach((node, offset) => {
            if (node.attrs[BLOCK_ID_ATTR] === target) {
              decorations.push(Decoration.node(offset, offset + node.nodeSize, {
                class: 'outline outline-2 outline-ring',
              }))
            }
          })
          return DecorationSet.create(state.doc, decorations)
        },
      },
    })]
  },
})

export const TiptapEditorAdapter = forwardRef<RichTextEditorHandle, RichTextEditorProps>(
  function TiptapEditorAdapter({ initialContent, variant = 'default', className, onChange, targetBlockId, onCopyBlockLink, onMissingBlock, inlineNoteLinks, noteTools, onNoteLinkGesture }, ref) {
    const { t } = useAppTranslation()
    const referenceScope = useContext(NoteBlockReferenceScope)
    const referenceScopeRef = useRef(referenceScope)
    referenceScopeRef.current = referenceScope
    const sourceLabel = useRef('')
    sourceLabel.current = t('knowledge_ui.note_input.source')
    const plainPaste = useRef(false)
    const noteEnabled = useRef(false)
    noteEnabled.current = Boolean(noteTools && !noteTools.reading)
    const [insertScope, setInsertScope] = useState<string | null>(null)
    const [dismissedSlash, setDismissedSlash] = useState<string | null>(null)
    const [composing, setComposing] = useState(false)
    const [dismissedLink, setDismissedLink] = useState<string | null>(null)
    const [renderKey, setRenderKey] = useState(0)
    const readSnapshot = useMemo(createNoteSnapshotReader, [])
    const initialContentKey = useMemo(() => JSON.stringify(initialContent), [initialContent])
    const extensions = useMemo(
      () => {
        const clipboardSpaceId = () => {
          const scope = referenceScopeRef.current
          return scope?.isCurrent() ? scope.spaceId : undefined
        }
        return [StarterKit.configure({ heading: { levels: [1, 2, 3] } }), BlockIds, BlockHighlight,
          NoteQueryNode.configure({ clipboardSpaceId }), NoteBlockReferenceNode.configure({ clipboardSpaceId })]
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
      content: initialContent,
      editorProps: {
        handleClick: (_view, _pos, event) => noteLinkGesture.current?.(event) ?? false,
        handleDOMEvents: {
          paste: () => {
            // ProseMirror shares its clipboard parser with drops. A drop
            // into a code block can set this flag without running handlePaste.
            plainPaste.current = false
            return false
          },
        },
        transformPastedText: (text, plain) => {
          plainPaste.current = plain
          return text
        },
        handlePaste: (view, event, slice) => {
          const plain = plainPaste.current
          plainPaste.current = false
          return noteEnabled.current && handleNotePaste(view, event, sourceLabel.current, plain ? slice : null)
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
      editor.commands.setContent(initialContent)
      applyingExternal.current = false
      // initialContentKey stands in for initialContent: an equal document in a new object must not reset the cursor.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor, initialContentKey])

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
      editor.state.doc.forEach((node, offset) => {
        if (node.attrs[BLOCK_ID_ATTR] !== targetId) return
        const element = editor.view.nodeDOM(offset)
        if (element instanceof HTMLElement) target = element
      })
      if (!target) {
        onMissingBlock?.()
        return
      }
      target.scrollIntoView({ block: 'center' })
    }, [editor, initialContentKey, onMissingBlock, targetBlockId])

    useImperativeHandle(
      ref,
      () => ({
        // Stripped on the way out, so the `blockId: null` a global attribute
        // leaves on nested paragraphs never reaches the server or a revision.
        getSnapshot: () => richTextSnapshotFromDocument(
          editor ? readSnapshot(editor.state.doc) : stripEmptyBlockIds(initialContent),
        ),
        getPlainText: () => editor?.getText() ?? '',
        focus: () => {
          editor?.commands.focus()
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
    const showInsert = noteTools && !reading && !composing && (showSlash || insertScope === noteTools.scope)
    const closeInsert = () => {
      setInsertScope(null)
      setDismissedSlash(slashKey)
    }
    const match = !reading && !composing && !showInsert && inlineNoteLinks && editor && inlineNoteLinkQuery(editor)
    const matchKey = match && JSON.stringify([inlineNoteLinks?.scope, match.trigger, match.from, match.query])
    const showInlineLinks = inlineNoteLinks && match && matchKey && matchKey !== dismissedLink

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

    return (
      <div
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
            } else if (buttons.length && (event.key === 'ArrowDown' || (index >= 0 && event.key === 'ArrowUp'))) {
              event.preventDefault()
              buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus()
            } else if (event.key === 'Enter' && index === -1 && showSlash && buttons.length && editor.view.dom.contains(event.target as Node)) {
              event.preventDefault()
              buttons[0].click()
            }
            return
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
            ? 'rich-text-page flex flex-col'
            : 'rounded-md border border-border bg-input overflow-hidden',
          className,
        )}
      >
        <div className={isPage ? 'sticky top-0 z-20 flex flex-wrap items-center gap-1 border-b border-border bg-background/95 py-1 backdrop-blur' : undefined}>
          {noteTools && <NoteReadingTools key={noteTools.scope} editor={editor} reading={reading}
            onReadingChange={next => { closeInsert(); noteTools.onReadingChange(next) }}
            onOutlineOpen={closeInsert}
            insert={reading ? undefined : {
              open: Boolean(showInsert),
              toggle: () => { if (showInsert) closeInsert(); else setInsertScope(noteTools.scope) },
            }} />}
          {reading && noteTools && <NoteManuscriptExport key={`export-${noteTools.scope}`} schema={editor.schema} openNotes={noteTools.openNotes} />}
          {!reading && <TiptapToolbar editor={editor} renderKey={renderKey} variant={variant} onCopyBlockLink={onCopyBlockLink}>
            {noteTools && <InsertNoteBlockReference key={noteTools.scope} editor={editor} />}
            {showInsert && <NoteInsertMenu editor={editor} slash={showSlash ? slash : null} onClose={closeInsert} />}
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
          </TiptapToolbar>}
        </div>
        <EditorContent
          editor={editor}
          className={cn(
            'rich-text-editor-content',
            reading && 'reader-tiptap-root select-text break-words',
            isPage ? 'flex-1 min-h-[60vh]' : variant === 'notes' ? 'min-h-[22rem]' : 'min-h-64',
          )}
        />
      </div>
    )
  },
)

interface TiptapToolbarProps {
  editor: NonNullable<ReturnType<typeof useEditor>>
  renderKey: number
  variant?: RichTextEditorProps['variant']
  onCopyBlockLink?: RichTextEditorProps['onCopyBlockLink']
  children?: ReactNode
}

function TiptapToolbar({ editor, renderKey, variant, onCopyBlockLink, children }: TiptapToolbarProps) {
  void renderKey
  const { t } = useAppTranslation()
  const isPage = variant === 'page'
  const { $from } = editor.state.selection
  const selectedBlock = $from.depth > 0 ? $from.node(1) : $from.nodeAfter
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
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      {children}
    </Button>
  )
}
