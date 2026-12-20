import type { MyNoteRow } from '@rainver/protocol'
import { ApiRequestError, notesApi } from '../../api/client'

export function accessRefusal(error: unknown) {
  return error instanceof ApiRequestError && [403, 404].includes(error.status)
}

// Only a complete, successful, source-specific lookup can prove absence.
// In particular a proxy's error page (even with status 403/404) cannot.
export async function lookupNoteAccessPage(source: string, ids: string[], signal?: AbortSignal) {
  const page = await notesApi.mine(new URLSearchParams({ starred: ids.join(','), source, lookup: 'all_states' }), signal)
  if (page.has_more !== false || !Array.isArray(page.items) || page.items.length > ids.length)
    throw new Error('Incomplete note access check')
  const requested = new Set(ids)
  const readable = new Map<string, MyNoteRow>()
  for (const row of page.items) {
    if (row?.space_id !== source || !requested.delete(row.id) || typeof row.can_read_content !== 'boolean')
      throw new Error('Unexpected note access result')
    if (row.can_read_content) readable.set(row.id, row)
  }
  return readable
}

export async function lookupNoteAccess(source: string, id: string, signal?: AbortSignal) {
  return (await lookupNoteAccessPage(source, [id], signal)).get(id) ?? null
}
