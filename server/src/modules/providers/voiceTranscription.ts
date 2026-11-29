import { HttpError } from "../routeUtils/common.js";

interface VoiceProvider {
  id: string;
  label: string;
  models: { id: string; label: string }[];
  transcribe: (audio: Blob, extension: string, model: string, key: string, signal: AbortSignal, fetcher: typeof fetch) => Promise<string>;
}

export const defaultVoiceProvider = "groq";
const providers = new Map<string, VoiceProvider>([
  [defaultVoiceProvider, {
    id: defaultVoiceProvider,
    label: "Groq",
    models: [
      { id: "whisper-large-v3", label: "Whisper Large V3" },
      { id: "whisper-large-v3-turbo", label: "Whisper Large V3 Turbo" },
    ],
    transcribe: requestGroqTranscription,
  }],
]);

export const voiceProviderCatalog = [...providers.values()].map(({ id, label, models }) => ({ id, label, models }));
export const getVoiceProvider = (id: string) => providers.get(id);

const GROQ_BASE = "https://api.groq.com/openai/v1";

export async function requestGroqTranscription(
  audio: Blob, extension: string, model: string, key: string, signal: AbortSignal, fetcher: typeof fetch,
): Promise<string> {
  const body = new FormData();
  body.append("file", audio, `recording.${extension}`);
  body.append("model", model);
  body.append("response_format", "json");
  const timeout = AbortSignal.timeout(45_000);
  try {
    const response = await fetcher(GROQ_BASE + "/audio/transcriptions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body,
      redirect: "error",
      signal: AbortSignal.any([signal, timeout]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new HttpError(429, "voice_rate_limit");
      if (response.status === 401 || response.status === 403) throw new HttpError(502, "voice_key_rejected");
      throw new HttpError(502, "voice_failed");
    }
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string") throw new HttpError(502, "voice_failed");
    return result.text.trim();
  } catch (error) {
    if (timeout.aborted) throw new HttpError(504, "voice_timeout");
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "voice_failed");
  }
}
