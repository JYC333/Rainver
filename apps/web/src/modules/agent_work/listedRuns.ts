import type { AgentAttentionReason, AgentAttentionRun } from '@rainver/protocol'
import type { RunListing } from '../runs/shownRuns'

/** The Runs a work, a conversation or a page of results names as this viewer's to read, from an answer asked for at `asked`. */
export function listedRuns(answer: { runs: readonly AgentAttentionRun[]; reasons?: readonly AgentAttentionReason[]; access_level?: 'summary' | 'full' }, asked: number): RunListing {
  if (answer.access_level === 'summary') return { asked, runIds: [] } // Named, but not to be read.
  const waiting = (answer.reasons ?? []).flatMap(reason => reason.kind === 'run_decision' || reason.kind === 'authorization' ? [reason.run_id] : [])
  return { asked, runIds: [...new Set([...answer.runs.map(run => run.run_id), ...waiting])] }
}
