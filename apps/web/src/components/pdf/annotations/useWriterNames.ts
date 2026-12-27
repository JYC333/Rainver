import { useEffect, useState } from 'react'
import { spacesApi } from '../../../api/client'
import type { ReaderCommentThread } from '../../../types/api'

/** The names of who wrote these comments. The members of the Space are read only when somebody appears who is not `known`. */
export function useWriterNames(spaceId: string | null, threads: readonly ReaderCommentThread[], known: ReadonlyMap<string, string>): (userId: string) => string | undefined {
  const [members, setMembers] = useState<{ spaceId: string; names: ReadonlyMap<string, string> } | null>(null)
  const names = members?.spaceId === spaceId ? members?.names : undefined
  const wanted = !names && threads.some(thread => thread.comments.some(comment => !known.has(comment.created_by_user_id)))
  useEffect(() => {
    if (!wanted || !spaceId) return
    const controller = new AbortController()
    spacesApi.members(spaceId, { spaceId, signal: controller.signal })
      .then(found => { if (!controller.signal.aborted) setMembers({ spaceId, names: new Map(found.map(member => [member.user_id, member.display_name])) }) }, () => {})
    return () => controller.abort()
  }, [wanted, spaceId])
  return userId => known.get(userId) ?? names?.get(userId)
}
