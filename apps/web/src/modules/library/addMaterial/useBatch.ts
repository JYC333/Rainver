import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useSpace } from '../../../contexts/SpaceContext'
import { batch, samePlace, underWay, type AddPlace, type AddRow } from './batch'

/** What is being added to one place, with how it stands. Takes up what an earlier page of this person began. */
export function useBatch(place: AddPlace) {
  const { userId } = useSpace()
  const { rows: all, usage } = useSyncExternalStore(batch.subscribe, batch.current)
  useEffect(() => { if (userId) void batch.restore(userId) })
  const { spaceId, projectId } = place
  return useMemo(() => {
    const rows = all.filter(row => samePlace(row.place, { spaceId, projectId })), count = (test: (row: AddRow) => boolean) => rows.filter(test).length
    const busy = count(underWay)
    return {
      all, rows, usage, busy, done: count(row => row.phase === 'done'), stopped: count(row => row.phase === 'failed' || row.phase === 'interrupted'),
      /** The files to decide about, once nothing else is on its way here. */
      deciding: busy ? [] : rows.filter(row => row.phase === 'deciding'),
    }
  }, [all, usage, spaceId, projectId])
}
export type Batch = ReturnType<typeof useBatch>
