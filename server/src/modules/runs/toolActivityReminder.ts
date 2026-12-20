import { createHash } from "node:crypto";
import type { ThreadEventDraft } from "../hosts/threadEventNormalization.js";

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Distinct starts include parallel tools. Only consecutive completed calls
 * with matching inputs, outcomes and visible results indicate repetition.
 * Hashes live in this launch only. Never use a match to skip execution. */
export function toolActivityReminder(delegated = true) {
  const started = new Set<string>();
  const pending = new Map<string, string>();
  const recent: string[] = [];
  let threshold = 100, sequences = 0, warned = false;
  const observe = (drafts: ThreadEventDraft[]) => {
    for (const draft of drafts) {
      const id = draft.tool_call_id;
      if (!id || (draft.event_type !== "tool_activity_started" && draft.event_type !== "tool_activity_finished")) continue;
      const details = draft.tool_details_json;
      if (draft.event_type === "tool_activity_started" && !started.has(id)) {
        started.add(id);
        if (["read", "search", "execute"].includes(draft.tool_kind ?? "") && draft.tool_input_summary) {
          pending.set(id, digest(JSON.stringify([draft.tool_kind, draft.tool_name, draft.tool_input_summary])));
        } else {
          recent.length = 0;
          warned = false;
        }
      }
      if (details?.input_truncated || details?.output_truncated || details?.presentation_reset || details?.subagent_key) {
        pending.delete(id);
        recent.length = 0;
        warned = false;
      }
      const input = pending.get(id);
      if (!input || (draft.status !== "succeeded" && draft.status !== "failed")) continue;
      pending.delete(id);
      if (!draft.tool_result_summary) {
        recent.length = 0;
        warned = false;
        continue;
      }
      recent.push(digest(JSON.stringify([input, draft.status, draft.tool_result_summary])));
      if (recent.length > 6) recent.shift();
      const repeats = [1, 2].some(n => recent.length >= 3 * n &&
        recent.slice(-2 * n).every((key, i) => key === recent[recent.length - 3 * n + i]));
      if (repeats && !warned) {
        sequences++;
        drafts.push({
          event_type: "status", status: "runtime_notice",
          text: JSON.stringify({
            severity: "warning", title: "The same tool sequence produced matching results three times.",
            description: "Reuse unchanged evidence. For a repeated failure, check the cause or try a different approach.",
          }),
        });
      }
      warned = repeats;
    }
    if (!delegated || started.size < threshold) return;
    while (started.size >= threshold) threshold *= 2;
    drafts.push({
      event_type: "status", status: "runtime_notice",
      text: JSON.stringify({
        severity: "warning", title: `This attempt has started ${started.size} tool calls.`,
        description: "Check progress and stop the Run if it is repeating completed work.",
      }),
    });
  };
  return Object.assign(observe, {
    stats: () => ({ tool_starts: started.size, repeated_tool_sequences: sequences }),
  });
}
