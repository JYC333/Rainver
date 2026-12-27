export type FileKind = 'pdf' | 'image' | 'audio' | 'video' | 'text'

/** The viewer for a type the server detected, or null for a file that can only be downloaded. */
export function fileKind(mediaType: string | null | undefined): FileKind | null {
  const type = mediaType?.split(';')[0]?.trim() ?? ''
  if (type === 'application/pdf') return 'pdf'
  const family = /^(image|audio|video|text)\//.exec(type)?.[1]
  return (family as FileKind | undefined) ?? null
}

/** Whether a file of this device begins like a PDF. Anything else waits for what the server finds. */
export async function startsAsPdf(file: Blob): Promise<boolean> {
  return new TextDecoder('latin1').decode(await file.slice(0, 1024).arrayBuffer()).includes('%PDF-')
}
