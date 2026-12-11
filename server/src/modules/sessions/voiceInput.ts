import type { ServerConfig } from "../../config.js";
import { dbPool, HttpError } from "../routeUtils/common.js";
import { resolveVoiceTranscriptionTarget } from "../settings/voiceTranscription.js";

import { startVoiceCleanup } from "./voiceCleanup.js";
import { getVoiceProvider } from "../providers/voiceTranscription.js";

export const VOICE_INPUT_MAX_BYTES = 10 * 1024 * 1024;
export const voiceInputExtensions = new Map([
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/mp4", "mp4"],
]);

export async function transcribeVoice(
  config: ServerConfig, identity: { spaceId: string; userId: string }, audio: Blob, extension: string, signal: AbortSignal,
) {
  const target = await resolveVoiceTranscriptionTarget(dbPool(config), config);
  if (!target) throw new HttpError(409, "voice_unconfigured");
  // Cleanup preparation is read-only and overlaps transcription; the model is called only with a full transcript.
  const cleanup = target.cleanupEnabled ? startVoiceCleanup(config, identity, signal) : null;
  const started = performance.now();
  let raw: string;
  try {
    raw = await getVoiceProvider(target.provider)!.transcribe(audio, extension, target.model, target.key, signal, globalThis.fetch);
  } catch (error) {
    cleanup?.cancel();
    throw error;
  }
  const recognitionMs = Math.round(performance.now() - started);
  const cleanupStart = performance.now();
  const result = cleanup ? await cleanup.polish(raw) : { text: raw, outcome: "disabled" };
  return {
    ...result, transcriptLength: raw.length, recognitionMs,
    cleanupMs: Math.round(performance.now() - cleanupStart), cleanupPrepareMs: cleanup?.prepareMs,
  };
}
