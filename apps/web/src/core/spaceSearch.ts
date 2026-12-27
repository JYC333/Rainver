import type { AllSpacesSource } from '@rainver/protocol'
import { ApiRequestError } from '../api/transport'

export type InSpace<Row> = Row & { space_id: string }

type SpaceRead = Pick<AllSpacesSource, 'space_id' | 'status'>

type SpaceReads<T> = { reads: Array<{ space_id: string; value: T }>; spaces: SpaceRead[] }

/**
 * The same read asked of several Spaces, each in its own authority. A Space
 * that refuses the person is left out; one that could not answer is named
 * (`failed`), so an incomplete result never passes for the whole. Only when
 * none could answer does the read itself fail.
 */
export async function readSpaces<T>(spaceIds: readonly string[], read: (spaceId: string) => Promise<T>): Promise<SpaceReads<T>> {
  const answers = await Promise.allSettled(spaceIds.map(read))
  const failures = answers.filter(answer => answer.status === 'rejected')
  if (failures.length && failures.length === answers.length) throw failures[0]!.reason
  return {
    reads: answers.flatMap((answer, index) => answer.status === 'fulfilled' ? [{ space_id: spaceIds[index]!, value: answer.value }] : []),
    spaces: answers.flatMap((answer, index) => {
      if (answer.status === 'rejected' && answer.reason instanceof ApiRequestError && [403, 404].includes(answer.reason.status)) return []
      return [{ space_id: spaceIds[index]!, status: answer.status === 'fulfilled' ? 'ok' as const : 'failed' as const }]
    }),
  }
}

/** One ranked search over several Spaces, merged by score; see {@link readSpaces}. */
export async function searchSpaces<Row extends { score: number }>(
  spaceIds: readonly string[],
  search: (spaceId: string) => Promise<{ items: Row[] }>,
): Promise<{ items: InSpace<Row>[]; spaces: SpaceRead[] }> {
  const { reads, spaces } = await readSpaces(spaceIds, search)
  return { items: reads.flatMap(({ space_id, value }) => value.items.map(item => ({ ...item, space_id }))).sort((a, b) => b.score - a.score), spaces }
}
