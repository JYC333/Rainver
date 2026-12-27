import { runsApi, type RequestOptions } from '../../api/client'
import type { Run } from '../../types/api'
import { nextOrder } from '../agent_work/localActivity'

/**
 * When each Run held by this tab was asked for. Kept beside the Run rather than in it: a Run is passed between a
 * surface, its cards and their controls as it is, and any two of them can be compared.
 */
const askedAt = new WeakMap<Run, number>()

/**
 * Reads a Run that will be shown where other reads of it are: a poll, the reread after a command, a card's own.
 * Its place among them is taken now, when it is asked for, whatever order the answers land in.
 */
export async function readRunInOrder(runId: string, options: RequestOptions): Promise<Run> {
  const asked = nextOrder()
  const run = await runsApi.get(runId, options)
  // Reads that shared a request share its answer, which is as late as the last of them.
  askedAt.set(run, Math.max(asked, askedAt.get(run) ?? 0))
  return run
}

/** Whether a Run was asked for before `moment` (`nextOrder`). One read some other way is taken as it comes. */
export function askedBefore(run: Run, moment: number | undefined): boolean {
  const asked = askedAt.get(run)
  return asked !== undefined && moment !== undefined && asked < moment
}

/** Whether a Run is the answer of a read asked for after `moment`. */
export function askedAfter(run: Run | undefined, moment: number): boolean {
  return Boolean(run) && (askedAt.get(run!) ?? moment) > moment
}

/** Which of two answers for one Run to show: the one asked for later. */
export function laterRun(held: Run | undefined, next: Run): Run {
  return held && askedBefore(next, askedAt.get(held)) ? held : next
}
