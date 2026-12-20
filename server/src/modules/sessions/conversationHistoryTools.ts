/**
 * The conversation history tools whose call is bounded end to end
 * (`CONVERSATION_HISTORY_LIMITS`). A call that reaches a bound answers the
 * retryable `operation_temporarily_unavailable` (503): the Run tool channel
 * returns it as 503, and Run degradation does not count it as a refusal.
 */
export const BOUNDED_HISTORY_TOOLS: ReadonlySet<string> = new Set(["conversation.search", "conversation.read"]);
