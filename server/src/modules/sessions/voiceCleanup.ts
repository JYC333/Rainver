import type { ServerConfig } from "../../config.js";
import { completeProviderMessages } from "../providers/invocation/invocation.js";
import { resolveProviderCommandStore } from "../providers/commands/store.js";
import { resolvePrompt } from "../prompts/resolver.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { readVoiceTranscriptionPolicy } from "../settings/voiceTranscription.js";
import { resolveVoiceCleanupBinding } from "../settings/voiceCleanupBinding.js";
import { dbPool, HttpError } from "../routeUtils/common.js";

const task = "voice_transcript_cleanup";
const maxTranscriptLength = 1_200;

export async function polishVoiceTranscript(
  config: ServerConfig, identity: { spaceId: string; userId: string }, transcript: string, signal: AbortSignal,
): Promise<{ text: string; outcome: string }> {
  if (!transcript.trim() || transcript.length > maxTranscriptLength || signal.aborted) {
    return { text: transcript, outcome: "skipped" };
  }
  return withVoiceCleanupDeadline(transcript, signal, async (attemptSignal) => {
    const { spaceId, userId } = identity;
    const store = resolveProviderCommandStore(config);
    const db = dbPool(config);
    const policy = await readVoiceTranscriptionPolicy(db);
    const selection = policy.cleanup_binding;
    if (!policy.enabled || !policy.cleanup_enabled || !selection || attemptSignal.aborted) return null;
    const provider = await resolveVoiceCleanupBinding(db, config, selection);
    if (!provider || attemptSignal.aborted) return null;
    const stillAuthorized = async () => {
      if (attemptSignal.aborted) return false;
      const current = await readVoiceTranscriptionPolicy(db);
      const binding = current.cleanup_binding;
      return current.enabled && current.cleanup_enabled && binding?.provider_id === selection.provider_id
        && binding.model === selection.model && binding.owner_user_id === selection.owner_user_id
        && Boolean(await resolveVoiceCleanupBinding(db, config, selection));
    };
    const settings = await readSpaceRetrievalSettings(db, spaceId);
    if (attemptSignal.aborted || (spaceId !== provider.space_id && !settings.externalEgressEnabled)) return null;
    const prompt = await resolvePrompt(db, {
      spaceId, userId, assetKey: "system.voice.transcript_cleanup",
    });
    const system = prompt.rendered_messages?.find(message => message.role === "system")?.content.trim();
    if (!system || prompt.validation_errors.length || attemptSignal.aborted) return null;
    const result = await completeProviderMessages(store, provider.space_id, {
      signal: attemptSignal,
      provider_id: selection.provider_id,
      model: selection.model,
      system,
      messages: [{ role: "user", content: JSON.stringify({ transcript }) }],
      egressPolicy: {
        externalEgressEnabled: settings.externalEgressEnabled,
        authorizeSend: async destination => {
          const current = await readSpaceRetrievalSettings(db, spaceId);
          if (!await stillAuthorized()
            || (!current.externalEgressEnabled && (spaceId !== provider.space_id || destination === "external_provider"))) {
            throw new HttpError(403, "Voice cleanup is no longer authorized.");
          }
        },
      },
      max_tokens: Math.min(1_536, Math.max(128, transcript.length * 2)),
      task,
      single_attempt: true,
      spend: {
        kind: "setup", setup: task, user_id: selection.owner_user_id,
        record_id: "system.voice_transcription", still_authorized: stillAuthorized,
      },
      metering: { subject_user_id: selection.owner_user_id },
    });
    return result.finish_reason && !["stop", "end_turn", "stop_sequence", "completed"].includes(result.finish_reason)
      ? null : result.text;
  });
}

export async function withVoiceCleanupDeadline(
  transcript: string, signal: AbortSignal, cleanup: (signal: AbortSignal) => Promise<string | null>,
  timeoutMs = 4_000,
): Promise<{ text: string; outcome: string }> {
  const controller = new AbortController();
  const attemptSignal = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fallback = { text: transcript, outcome: "timeout_or_cancelled" };
  let onAbort: () => void = () => {};
  try {
    if (attemptSignal.aborted) return fallback;
    const aborted = new Promise<typeof fallback>(resolve => {
      onAbort = () => resolve(fallback);
      attemptSignal.addEventListener("abort", onAbort, { once: true });
    });
    const result = cleanup(attemptSignal).then(value => {
      const text = value?.trim();
      return text && !hasTranscriptWrapper(text) && text.length >= Math.floor(transcript.length * 0.5)
        && text.length <= Math.max(12, Math.ceil(transcript.length * 1.5)) ? { text, outcome: "cleaned" } : { text: transcript, outcome: "unavailable" };
    }, () => ({ text: transcript, outcome: "failed" }));
    return await Promise.race([result, aborted]);
  } finally {
    clearTimeout(timer);
    attemptSignal.removeEventListener("abort", onAbort);
  }
}


function hasTranscriptWrapper(text: string): boolean {
  if (text.startsWith("```") || /\{\s*"transcript"\s*:/.test(text)) return true;
  if (!/^[{["]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
