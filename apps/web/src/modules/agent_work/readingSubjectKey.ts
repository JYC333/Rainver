import type { AgentAttentionRevision, RunTurn } from '@rainver/protocol'

/** One conversation across every Space of this account. */
export const conversationKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`

/** Reading-row identity excludes revision/attempt, matching the server's subject grain. */
export function readingSubjectKey(subject: AgentAttentionRevision): string {
  const id = subject.kind === 'message' ? subject.message_id
    : subject.kind === 'run_result' || subject.kind === 'run_decision' ? subject.run_id
    : subject.kind === 'authorization' ? subject.authorization_request_id
    : subject.kind === 'proposal' ? subject.proposal_id
    : subject.kind === 'task' ? subject.task_id : subject.merge_id
  return JSON.stringify([subject.kind, id])
}

/** Revisions are equality tokens; an attempt change is also a new result. */
export function sameReadingRevision(a: AgentAttentionRevision, b: AgentAttentionRevision): boolean {
  return readingSubjectKey(a) === readingSubjectKey(b) && a.revision === b.revision
    && (a.kind !== 'run_result' || b.kind === 'run_result' && a.attempt_id === b.attempt_id)
}

export const turnEnded = (turn: RunTurn) => turn.state === 'done' || turn.state === 'failed'

/**
 * Whether this Run's Turn, on the screen, shows exactly this subject. A reply counts only in the version the server
 * names. A decision never does: a Turn says that one is waited for, while its controls show it (`decisionDisplayed`).
 */
export function turnShows(runId: string, turn: RunTurn, subject: AgentAttentionRevision): boolean {
  if (turn.reading_subject !== undefined) return turn.reading_subject !== null && sameReadingRevision(subject, turn.reading_subject)
  // A server released before `reading_subject` names at most the result's version, and no reply.
  const version = turn.result_version
  return subject.kind === 'run_result' && subject.run_id === runId && turnEnded(turn)
    && (!version || version.attempt_id === subject.attempt_id && version.revision === subject.revision)
}
