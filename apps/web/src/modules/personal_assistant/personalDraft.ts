import type { ChangeEvent } from 'react'

// Only a contiguous hand-typed prefix can address members. Keep it when
// editing the imported body, including when inserting an address before it.
export function editedPrefix(previous: string, end: number, text: string, caret: number,
  event?: ChangeEvent<HTMLTextAreaElement>, pasteStart?: number) {
  if (!text) return 0
  const input = event?.nativeEvent as InputEvent | undefined
  if (input?.inputType?.startsWith('insertFromPaste')) return Math.min(end, pasteStart ?? 0)
  if (input && /^(insertFromDrop|insertFromDictation|history)/.test(input.inputType)) return 0
  if (end === previous.length) return text.length
  const start = caret - (input?.data?.length ?? 0)
  if (start > end) return end
  return Math.max(caret, end + text.length - previous.length)
}

export function trimmedPrefix(text: string, end: number) {
  return Math.max(0, Math.min(text.trim().length, end - (text.length - text.trimStart().length)))
}
