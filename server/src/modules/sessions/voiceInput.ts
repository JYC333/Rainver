import type { ServerConfig } from "../../config.js";
import { dbPool, HttpError } from "../routeUtils/common.js";
import { resolveVoiceTranscriptionTarget } from "../settings/voiceTranscription.js";

import { polishVoiceTranscript } from "./voiceCleanup.js";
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
  const started = performance.now();
  const raw = await getVoiceProvider(target.provider)!.transcribe(audio, extension, target.model, target.key, signal, globalThis.fetch);
  const recognitionMs = Math.round(performance.now() - started);
  const cleanupStart = performance.now();
  const result = target.cleanupEnabled
    ? await polishVoiceTranscript(config, identity, raw, signal)
    : { text: raw, outcome: "disabled" };
  return { ...result, transcriptLength: raw.length, recognitionMs, cleanupMs: Math.round(performance.now() - cleanupStart) };
}
