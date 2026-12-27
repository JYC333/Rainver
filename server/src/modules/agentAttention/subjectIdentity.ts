import type { AgentAttentionRevision } from "@rainver/protocol";

export function subjectId(subject: AgentAttentionRevision): string {
  switch (subject.kind) {
    case "message":
      return subject.message_id;
    case "run_result":
    case "run_decision":
      return subject.run_id;
    case "authorization":
      return subject.authorization_request_id;
    case "proposal":
      return subject.proposal_id;
    case "task":
      return subject.task_id;
    case "task_merge":
      return subject.merge_id;
  }
}
