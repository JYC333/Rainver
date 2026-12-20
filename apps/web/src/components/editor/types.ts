export const RICH_TEXT_CONTENT_FORMAT = 'prosemirror_json' as const
export const RICH_TEXT_SCHEMA_VERSION = 1 as const

export type RichTextContentFormat = typeof RICH_TEXT_CONTENT_FORMAT
export type RichTextSchemaVersion = typeof RICH_TEXT_SCHEMA_VERSION
export type RichTextDocument = Record<string, unknown>

export interface RichTextSnapshot {
  content_json: RichTextDocument
  content_format: RichTextContentFormat
  content_schema_version: RichTextSchemaVersion
}

export interface RichTextEditorHandle {
  getSnapshot: () => RichTextSnapshot
  getPlainText: () => string
  focus: (options?: { scrollIntoView?: boolean }) => void
}

export interface InlineNoteLink { spaceId?: string; version?: number; pinned?: boolean; id: string; label: string; href: string }
export type InlineNoteLinkSearch = (query: string, blocksOnly: boolean, signal: AbortSignal) => Promise<InlineNoteLink[]>
export interface InlineNoteBlock { version?: number; label: string; sourceBlockId: string }
export interface ManuscriptNote { id: string; title: string }
export type InlineBlockLoad = (noteId: string, signal: AbortSignal, spaceId?: string) => Promise<InlineNoteBlock[]>

export interface RichTextEditorProps {
  initialContent: RichTextDocument
  active?: boolean
  /**
   * `default`/`notes` render the editor as a bordered field. `page` renders it
   * borderless and full-bleed for a document-style surface (no card box), with a
   * sticky formatting toolbar — used by the open-note editor.
   */
  variant?: 'default' | 'notes' | 'page'
  className?: string
  noteTools?: { scope: string; reading: boolean; onReadingChange?: (reading: boolean) => void; openNotes?: ManuscriptNote[] }
  targetBlockId?: string
  inlineNoteLinks?: { scope: string; search: InlineNoteLinkSearch; loadBlocks: InlineBlockLoad }
  onNoteLinkGesture?: (event: MouseEvent) => boolean
  onCopyBlockLink?: (blockId: string, pinned?: boolean) => void
  onMissingBlock?: () => void
  /** Fired on user-driven content edits (not when content is set programmatically). */
  onChange?: () => void
}
