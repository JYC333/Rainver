import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ProviderProxyRoute } from "../providers/proxy/lease.js";
import {
  MINIMAX_CHAT_MODEL,
  MINIMAX_CN_ORIGIN,
  MINIMAX_GLOBAL_ORIGIN,
  miniMaxOfficialAnthropicOrigin,
} from "../providers/miniMaxEndpoints.js";

class OpenCodeProviderConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OpenCodeProviderConfigError";
  }
}

interface OpenCodeProviderConfigHandle {
  model: string;
  restore(): Promise<void>;
}

/**
 * Materializes a run-scoped OpenCode provider. The provider proxy token is
 * written only to the ephemeral project config and is revoked after the run;
 * it is never placed in the subprocess environment.
 */
export async function writeOpenCodeProviderConfig(input: {
  sandboxCwd: string | null;
  route: ProviderProxyRoute;
  providerType: string | null;
  upstreamBaseUrl: string;
  providerName: string;
  proxyBaseUrl: string;
  leaseToken: string;
  model: string;
  availableModels: string[];
}): Promise<OpenCodeProviderConfigHandle> {
  if (!input.sandboxCwd) {
    throw new OpenCodeProviderConfigError(
      "opencode_sandbox_required",
      "OpenCode provider configuration requires a sandbox working directory.",
    );
  }
  const configPath = resolve(input.sandboxCwd, "opencode.json");
  const root = resolve(input.sandboxCwd);
  if (!configPath.startsWith(`${root}/`)) {
    throw new OpenCodeProviderConfigError("opencode_config_path_invalid", "OpenCode config escapes the sandbox.");
  }
  let originalText: string | null = null;
  try {
    originalText = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") {
      throw new OpenCodeProviderConfigError("opencode_config_invalid", "OpenCode project config could not be read.");
    }
  }
  const document = originalText === null ? {} : await parseJsonObject(originalText);
  const providerId = applyOpenCodeProviderConfig(document, input);
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(configPath, JSON.stringify(document, null, 2), { encoding: "utf8", mode: 0o600 });
  return {
    model: openCodeModelId(input.model, providerId),
    restore: async () => {
      if (originalText === null) {
        await rm(configPath, { force: true });
        return;
      }
      await writeFile(configPath, originalText, { encoding: "utf8", mode: 0o600 });
    },
  };
}

/** The custom provider id a binding declares unless a built-in provider applies. */
export const OPENCODE_PROVIDER_ID = "rainver_provider";

/**
 * OpenCode's built-in MiniMax providers, keyed by the official origin whose
 * region each one is: `minimax` is the global platform, `minimax-cn` the
 * mainland one (its current and its legacy origin). Both load OpenCode's own
 * MiniMax implementation, which a custom `@ai-sdk/anthropic` provider does not.
 */
const OPENCODE_MINIMAX_PROVIDERS: Readonly<Record<string, string>> = {
  [MINIMAX_GLOBAL_ORIGIN]: "minimax",
  [MINIMAX_CN_ORIGIN]: "minimax-cn",
  "https://api.minimaxi.com": "minimax-cn",
};

/**
 * The built-in OpenCode provider id for a MiniMax connection, or null. Only
 * the connection's recorded vendor and its Anthropic URL decide: an official
 * MiniMax Anthropic root selects the provider of that same region. A custom
 * or gateway URL, another vendor, or another protocol selects none. The
 * connection's name and key are never read, so neither can select a region.
 */
export function openCodeBuiltInProviderId(input: {
  route: ProviderProxyRoute;
  providerType: string | null;
  upstreamBaseUrl: string;
}): string | null {
  if (input.route !== "anthropic" || input.providerType !== "minimax") return null;
  const origin = miniMaxOfficialAnthropicOrigin(input.upstreamBaseUrl);
  return origin ? OPENCODE_MINIMAX_PROVIDERS[origin] ?? null : null;
}

/**
 * The provider id a binding declares: the built-in one when the connection
 * selects one and the bound model is a MiniMax chat model, else
 * `rainver_provider`. Either way OpenCode is pointed at the same lease, so the
 * choice changes which client implementation speaks to the proxy, never the
 * upstream, its region or the credential.
 */
export function openCodeProviderId(input: {
  route: ProviderProxyRoute;
  providerType: string | null;
  upstreamBaseUrl: string;
  model: string;
}): string {
  const builtIn = openCodeBuiltInProviderId(input);
  return builtIn && MINIMAX_CHAT_MODEL.test(input.model) ? builtIn : OPENCODE_PROVIDER_ID;
}

/**
 * How OpenCode addresses a bound model: `<providerId>/<model>`, where the
 * provider id is the one `applyOpenCodeProviderConfig` declared for the
 * binding. Every place that needs the identifier passes that id, so the config
 * OpenCode reads and the value ACP is told cannot drift apart.
 */
export function openCodeModelId(model: string, providerId: string = OPENCODE_PROVIDER_ID): string {
  return `${providerId}/${model}`;
}

/**
 * The AI SDK package OpenCode loads for the bound provider, and the base URL
 * that package is given, per lease route. The route is the wire protocol the
 * proxy forwards verbatim, so the package must speak exactly that protocol.
 *
 * - `anthropic`: `@ai-sdk/anthropic`, so OpenCode applies its own Anthropic
 *   prompt-cache breakpoints. That package posts to `<baseURL>/messages`, and
 *   a Claude-compatible upstream is recorded without `/v1` (the form Claude
 *   Code's `ANTHROPIC_BASE_URL` takes), so the lease URL gains `/v1` here and
 *   the proxy forwards `/v1/messages` onto the upstream.
 * - `openai`: `@ai-sdk/openai-compatible` on the lease URL itself; the
 *   OpenAI-compatible upstream already carries its `/v1`.
 */
const OPENCODE_PROVIDER_PACKAGES: Record<ProviderProxyRoute, { npm: string; baseUrl: (leaseUrl: string) => string }> = {
  anthropic: { npm: "@ai-sdk/anthropic", baseUrl: (leaseUrl) => `${leaseUrl.replace(/\/+$/, "")}/v1` },
  openai: { npm: "@ai-sdk/openai-compatible", baseUrl: (leaseUrl) => leaseUrl },
};

/**
 * Merges the binding into an OpenCode config document, in place, and returns
 * the provider id it declared.
 *
 * Shared with the remote path so both produce the same provider block — the
 * `npm` field in particular is what makes a non-registry provider loadable at
 * all, and a second implementation is how that silently goes missing.
 *
 * A built-in MiniMax provider (`openCodeProviderId`) keeps OpenCode's own
 * package and model metadata: the block sets only the lease URL (with `/v1`,
 * as for any Anthropic route) and the lease token, never `npm`. It is also the
 * only provider the document enables, so neither OpenCode's free hosted
 * models nor any other registry provider can serve, or title, a bound run.
 */
export function applyOpenCodeProviderConfig(
  document: Record<string, unknown>,
  input: {
    route: ProviderProxyRoute;
    providerType: string | null;
    upstreamBaseUrl: string;
    providerName: string;
    proxyBaseUrl: string;
    leaseToken: string;
    model: string;
    availableModels: string[];
  },
): string {
  const binding = OPENCODE_PROVIDER_PACKAGES[input.route];
  const providerId = openCodeProviderId(input);
  const builtIn = providerId !== OPENCODE_PROVIDER_ID;
  const provider = recordValue(document.provider);
  const current = recordValue(provider[providerId]);
  const models = { ...recordValue(current.models) };
  for (const model of Array.from(new Set([input.model, ...input.availableModels].filter(Boolean)))) {
    models[model] = { ...recordValue(models[model]), name: model };
  }
  document.$schema = "https://opencode.ai/config.json";
  document.provider = {
    ...provider,
    [providerId]: {
      ...current,
      ...(builtIn ? {} : { npm: binding.npm }),
      name: input.providerName,
      options: {
        ...recordValue(current.options),
        baseURL: binding.baseUrl(input.proxyBaseUrl),
        apiKey: input.leaseToken,
      },
      models,
    },
  };
  if (builtIn) document.enabled_providers = [providerId];
  return providerId;
}

async function parseJsonObject(text: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new OpenCodeProviderConfigError("opencode_config_invalid", "OpenCode project config must be a JSON object.");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof OpenCodeProviderConfigError) throw error;
    throw new OpenCodeProviderConfigError("opencode_config_invalid", "OpenCode project config must be valid JSON.");
  }
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
