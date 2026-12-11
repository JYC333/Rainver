import { NoteBlockReferenceSchema, type NoteBlockReference } from '@rainver/protocol'

export function parseNoteBlockHash(noteId: string, hash: string): NoteBlockReference | null {
  const match = /^#note-(?:version-(\d+)-)?block-(.+)$/.exec(hash)
  if (!match) return null
  try {
    const parsed = NoteBlockReferenceSchema.safeParse({
      noteId,
      sourceBlockId: decodeURIComponent(match[2]!),
      version: match[1] ? Number(match[1]) : null,
    })
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function noteBlockHash(blockId: string, version: number | null = null): string {
  return `#note-${version === null ? '' : `version-${version}-`}block-${encodeURIComponent(blockId)}`
}

export function parseNoteBlockLink(value: string, location: URL, spaceId: string): NoteBlockReference | null {
  try {
    const url = new URL(value, location)
    if (url.origin !== location.origin) return null
    const path = /^\/spaces\/([^/]+)\/(?:knowledge|projects\/[^/]+)\/notes\/([^/]+)\/?$/.exec(url.pathname)
    if (!path || decodeURIComponent(path[1]!) !== spaceId) return null
    return parseNoteBlockHash(decodeURIComponent(path[2]!), url.hash)
  } catch {
    return null
  }
}
