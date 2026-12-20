import { forwardRef, useState } from 'react'
import type { NotePositions } from './NotePosition'
import type { RichTextEditorHandle, RichTextEditorProps } from './types'
import { TiptapEditorAdapter } from './TiptapEditorAdapter'

export const RichTextEditor = forwardRef<RichTextEditorHandle, RichTextEditorProps>(
  function RichTextEditor(props, ref) {
    // Keep only navigation offsets across notes. Each document needs its
    // own editing state and undo history, even when the initial JSON matches.
    const [positions] = useState<NotePositions>(() => new Map())
    return <TiptapEditorAdapter key={props.noteTools?.scope} {...props} positions={positions} ref={ref} />
  },
)
