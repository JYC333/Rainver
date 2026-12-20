import { spawn, type ChildProcess } from "node:child_process";
import { acpRuntimeInfo, isAcpAuthRequiredError, parseAcpWireConfigOptions, type RuntimeAuthMethod, type RuntimeOptionChoice, type RuntimeOptions, type RuntimeSessionConfigOption } from "@rainver/protocol";
import { terminalAuthAvailable } from "./terminalAuth.js";
import { helperProcessEnv } from "./providerBinding.js";
import { killProcessGroup } from "./processGroup.js";

/** Keep the runtime held until its probe has drained and exited, not just answered. */
function closeProbeProcess(child: ChildProcess, onFailure?: (reason: string) => void): Promise<void> {
  if (!child.pid || ((child.exitCode !== null || child.signalCode !== null)
    && [child.stdout, child.stderr].every(stream => !stream || stream.destroyed || stream.readableEnded))) return Promise.resolve();
  return new Promise(resolve => {
    let closed = false;
    let terminating = false;
    let escalated = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const termTimer = setTimeout(() => {
      terminating = true;
      onFailure?.("ACP probe did not exit after stdin closed; terminating its process group");
      killProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        escalated = true;
        killProcessGroup(child, "SIGKILL");
        if (closed) resolve();
      }, 3_000);
      killTimer.unref?.();
    }, 10_000);
    termTimer.unref?.();
    child.once("close", () => {
      closed = true;
      clearTimeout(termTimer);
      if (!terminating || escalated) resolve();
      // The adapter can exit on SIGTERM while a descendant ignores it. Keep
      // the group escalation alive even after the adapter's pipes close.
      else killTimer?.ref();
    });
    // EOF lets an ACP adapter dispose its SDK query and flush credentials.
    // Sending SIGTERM as soon as session/new answers can interrupt that work.
    try { child.stdin?.end(); } catch { /* the close event owns completion */ }
  });
}

/**
 * What a runtime says it can be set to, asked over ACP rather than guessed.
 *
 * Do not hardcode the list. Claude's effort levels are not Codex's, and a
 * bare `low`/`medium`/`high` misses values a runtime really offers (`1m`,
 * `default`). Only the runtime knows. Ask it over ACP.
 */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** ACP v1 omits optional prompt variants when unsupported. */
export function parseAcpPromptCapabilities(resultValue: unknown): RuntimeOptions["prompt_capabilities"] {
  const result = record(resultValue);
  if (!Object.prototype.hasOwnProperty.call(result, "agentCapabilities")) return null;
  const agent = record(result.agentCapabilities);
  const prompt = record(agent.promptCapabilities);
  return {
    image: prompt.image === true,
    embedded_context: prompt.embeddedContext === true,
    // ResourceLink is part of ACP's baseline prompt content.
    resource_link: true,
  };
}

/** ACP defaults a missing method type to protocol-driven Agent Auth. */
export function parseAcpAuthMethods(value: unknown): RuntimeAuthMethod[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): RuntimeAuthMethod[] => {
    const method = record(raw);
    const id = stringOrNull(method.id);
    const name = stringOrNull(method.name) ?? id;
    const type = method.type === "terminal" ? "terminal" : method.type === undefined || method.type === "agent" ? "agent" : null;
    if (!id || !name || !type) return [];
    return [{
      id,
      name,
      description: stringOrNull(method.description),
      type,
      args: Array.isArray(method.args) ? method.args.filter((item): item is string => typeof item === "string") : [],
      env: Object.fromEntries(Object.entries(record(method.env)).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    }];
  });
}

/** Defensive ACP-wire parser, exported so the protocol shape is testable without spawning a CLI. */
export function parseAcpSessionOptions(resultValue: unknown): RuntimeOptions {
  const result = record(resultValue);
  return { config_options: parseAcpWireConfigOptions(result.configOptions) };
}

/**
 * Parses Cursor's `cursor/list_available_models` ACP extension result into a
 * canonical `model` select option. These values live in Cursor's parameterized
 * model identifier space (`clientCapabilities._meta.parameterizedModelPicker`),
 * never in its legacy `variants` space (`default[]`). Returns null when the
 * runtime reported no valid models; never synthesizes or hardcodes choices.
 */
export function parseCursorAvailableModels(resultValue: unknown): RuntimeSessionConfigOption | null {
  const result = record(resultValue);
  if (!Array.isArray(result.models)) return null;
  const seen = new Set<string>();
  const choices: RuntimeOptionChoice[] = [];
  for (const item of result.models) {
    if (choices.length >= 500) break;
    const entry = record(item);
    const value = stringOrNull(entry.value);
    if (!value || value.length > 256 || seen.has(value)) continue;
    seen.add(value);
    const name = stringOrNull(entry.name);
    choices.push({
      value,
      name: name ? name.slice(0, 256) : null,
      description: null,
      group: null,
    });
  }
  if (choices.length === 0) return null;
  const currentValue = choices.some((choice) => choice.value === "default")
    ? "default"
    : choices[0]!.value;
  return {
    id: "model",
    name: "Model",
    description: null,
    category: "model",
    type: "select",
    current_value: currentValue,
    options: choices,
  };
}

export { isAcpAuthRequiredError } from "@rainver/protocol";

/**
 * Checks that a newly materialized executable can answer ACP initialize.
 * It deliberately does not open a Session: installation readiness must not
 * depend on a native account being logged in or a Rainver provider existing.
 */
export async function probeAcpHealth(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs = 15_000,
): Promise<boolean> {
  return (await probeAcpIdentity(command, args, env, cwd, timeoutMs)) !== null;
}

/**
 * Whether an executable speaks ACP, and what it says it is: the `initialize`
 * answer's `agentInfo.version`, when the agent gives one. The one way to
 * tell that a binary found by name is a copy of an agent, since ACP has no
 * discovery and a name proves nothing. Null when it does not answer in time,
 * exits first, or answers something that is not ACP.
 */
export function probeAcpIdentity(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs = 15_000,
): Promise<{ name?: string; version: string | null } | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    let child: ReturnType<typeof spawn>;
    const finish = (identity: { name?: string; version: string | null } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void closeProbeProcess(child).then(() => resolve(identity));
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(command, args, {
        cwd,
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...helperProcessEnv(process.env), ...env },
        detached: process.platform !== "win32",
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer = (buffer + chunk.toString("utf8")).slice(-64 * 1024);
      let at = buffer.indexOf("\n");
      while (at !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf("\n");
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          message = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        if (message.id !== 1) continue;
        const result = message.result && typeof message.result === "object" && !Array.isArray(message.result)
          ? message.result as Record<string, unknown>
          : null;
        const healthy = message.jsonrpc === "2.0"
          && message.error === undefined
          && result !== null
          && result.protocolVersion === 1;
        const agentInfo = healthy && result!.agentInfo && typeof result!.agentInfo === "object"
          ? result!.agentInfo as Record<string, unknown>
          : null;
        finish(healthy ? { ...(typeof agentInfo?.name === "string" ? { name: agentInfo.name.slice(0, 128) } : {}), version: typeof agentInfo?.version === "string" ? agentInfo.version.slice(0, 100) : null } : null);
        return;
      }
    });
    child.once("error", () => finish(null));
    child.once("close", () => finish(null));
    child.stdin?.once("error", () => finish(null));
    child.stdin?.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: "rainver-host-health", version: "1" },
      },
    })}\n`);
  });
}

export function parseAcpSessionProbeResult(
  result: unknown,
  error: unknown,
  authMethods: RuntimeAuthMethod[],
  promptCapabilities: RuntimeOptions["prompt_capabilities"] = null,
): RuntimeOptions | null {
  const capabilityFields = promptCapabilities
    ? { prompt_capabilities: promptCapabilities }
    : {};
  if (error !== undefined && !isAcpAuthRequiredError(error)) {
    // The session probe is inconclusive, but the auth methods came from a
    // successful `initialize` and are the only login path a registry agent
    // has. Not every agent reports a missing login as ACP's `auth_required`;
    // dropping the methods here left such a copy with no Log in button and
    // no way to ever become logged in. Keep them; the login state is unknown.
    if (authMethods.length === 0) return null;
    return { config_options: [], auth_methods: authMethods, session_available: null, ...capabilityFields };
  }
  return {
    ...parseAcpSessionOptions(result),
    auth_methods: authMethods,
    session_available: error === undefined,
    ...capabilityFields,
  };
}

/**
 * Opens one ACP session to read its `configOptions`, then drains it through EOF.
 *
 * Deliberately not part of the per-heartbeat capability probe: this starts an
 * agent process, which costs orders of magnitude more than `--version`. The
 * caller decides how often it is worth paying — the answer changes only when
 * the CLI is reconfigured or upgraded.
 *
 * A runtime that is not installed or is slow to start yields null rather than
 * throwing: a probe that cannot answer must cost the option list,
 * never the heartbeat that carries it.
 */
export function probeAcpOptions(
  command: string,
  args: string[],
  env: Record<string, string>,
  /** Must not be a real workspace: some runtimes snapshot or index whatever they are opened in. */
  cwd: string,
  timeoutMs = 20_000,
  /**
   * Told why a probe yielded nothing. The null result is deliberate (a probe
   * must never cost the heartbeat). Do not return a silent null. The copy
   * would have no login button and no explanation anywhere; the reason goes
   * to the daemon log.
   */
  onFailure?: (reason: string) => void,
  runtimeKey?: string,
  options: {
    /**
     * Whether a session refused with auth_required may be retried after an
     * ACP `authenticate`. For an Agent whose `authenticate` is interactive
     * (Antigravity opens a browser OAuth flow and waits on the redirect), a
     * probe that calls it starts a login nobody asked for and then kills
     * it; the caller says no when the copy's credential file is known to
     * be absent, and the probe reports "not logged in" with the methods.
     */
    authenticate?: boolean;
  } = {},
): Promise<RuntimeOptions | null> {
  return new Promise((resolve) => {
    let authMethods: RuntimeAuthMethod[] = [];
    let acp: RuntimeOptions["acp"] = null;
    let promptCapabilities: RuntimeOptions["prompt_capabilities"] = null;
    let settled = false;
    let stderr = "";
    // ACP Agent Auth is per process: a copy that is logged in on this host
    // still answers its first session request with "authenticate first". Do
    // what a Run's session controller does — authenticate with the advertised
    // Agent-Auth method once and ask again. `session_available` reports whether
    // ACP session setup succeeded, independently of any native login file.
    let authenticateTried = false;
    let sessionRequestId = 2;
    let cursorModelsTried = false;
    let cursorModelsRequestId = 5;
    let savedSessionError: unknown = undefined;
    let authRetryTarget: "session" | "cursor_models" = "session";
    const openSession = () => {
      send({ jsonrpc: "2.0", id: sessionRequestId, method: "session/new", params: { cwd, mcpServers: [] } });
    };
    const requestCursorModels = () => {
      send({ jsonrpc: "2.0", id: cursorModelsRequestId, method: "cursor/list_available_models", params: {} });
    };
    const stderrTail = () => {
      const text = stderr.trim();
      return text ? `; stderr: ${text.slice(-600).replace(/\s+/g, " ")}` : "";
    };
    const finish = (value: RuntimeOptions | null, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (value === null && reason) onFailure?.(reason);
      void closeProbeProcess(child, onFailure).then(() => resolve(value ? { ...value, ...(acp ? { acp } : {}) } : value));
    };
    /**
     * The session probe never concluded — but `initialize` did, and the auth
     * methods it advertised are the only login path a registry agent has.
     * An agent that starts its own browser login on `session/new` when it
     * holds no credential (Antigravity prints an OAuth URL and waits for
     * the redirect) answers nothing within any timeout; dropping the
     * methods then left the copy with no Log in button and no way to
     * ever get one. Keep them; the login state is unknown, as it is for a
     * session that fails for a reason other than auth_required.
     */
    const inconclusive = (reason: string) => {
      if (settled) return;
      if (authMethods.length === 0) {
        finish(null, reason);
        return;
      }
      onFailure?.(`${reason} — login methods kept from initialize, login state unknown`);
      finish({
        config_options: [],
        auth_methods: authMethods,
        session_available: null,
        ...(promptCapabilities ? { prompt_capabilities: promptCapabilities } : {}),
      });
    };
    const timer = setTimeout(() => inconclusive(`no answer within ${Math.round(timeoutMs / 1000)}s${stderrTail()}`), timeoutMs);
    timer.unref?.();

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...helperProcessEnv(process.env, runtimeKey ?? ""), ...env },
        detached: process.platform !== "win32",
      });
    } catch (error) {
      clearTimeout(timer);
      onFailure?.(`cannot start ${command}: ${error instanceof Error ? error.message : String(error)}`);
      resolve(null);
      return;
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    // A write to an agent that already exited fails asynchronously with EPIPE
    // on the stream, not in `send`'s try; unheard, it ends the daemon.
    child.stdin?.on("error", (error) => {
      finish(null, `stdin closed: ${error.message}${stderrTail()}`);
    });

    const send = (frame: Record<string, unknown>) => {
      try { child.stdin?.write(`${JSON.stringify(frame)}\n`); } catch (error) {
        finish(null, `stdin closed: ${error instanceof Error ? error.message : String(error)}${stderrTail()}`);
      }
    };

    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let at = buffer.indexOf("\n");
      while (at !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf("\n");
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) {
            finish(null, `initialize failed: ${JSON.stringify(message.error)}`);
            continue;
          }
          acp = acpRuntimeInfo(message.result);
          authMethods = parseAcpAuthMethods(record(message.result).authMethods)
            .filter((method) => method.type !== "terminal" || terminalAuthAvailable());
          promptCapabilities = parseAcpPromptCapabilities(message.result);
          openSession();
          continue;
        }
        if (message.id === sessionRequestId) {
          const agentMethod = authMethods.find((method) => method.type === "agent");
          if (message.error && !authenticateTried && agentMethod && isAcpAuthRequiredError(message.error)) {
            if (options.authenticate === false) {
              // Not logged in, by the credential file; asking the Agent to
              // authenticate would start its login. Report exactly that.
              finish({
                config_options: [],
                auth_methods: authMethods,
                session_available: false,
                ...(promptCapabilities ? { prompt_capabilities: promptCapabilities } : {}),
              });
              continue;
            }
            authenticateTried = true;
            authRetryTarget = "session";
            send({ jsonrpc: "2.0", id: 3, method: "authenticate", params: { methodId: agentMethod.id } });
            continue;
          }
          // Cursor 2026.12.15 enforces workspace trust inside `session/new`
          // before returning `configOptions`. Probes must never trust a temp
          // dir or pass `--trust`; ask Cursor's session-free ACP extension on
          // the same initialized process instead.
          if (message.error && !isAcpAuthRequiredError(message.error) && runtimeKey === "acp_cursor" && !cursorModelsTried) {
            savedSessionError = message.error;
            cursorModelsTried = true;
            requestCursorModels();
            continue;
          }
          const parsed = parseAcpSessionProbeResult(message.result, message.error, authMethods, promptCapabilities);
          finish(
            parsed,
            parsed === null
              ? `session/new failed with a reason other than auth_required and initialize advertised no auth method: ${JSON.stringify(message.error)}`
              : undefined,
          );
          continue;
        }
        if (message.id === cursorModelsRequestId && cursorModelsTried) {
          const agentMethod = authMethods.find((method) => method.type === "agent");
          if (message.error && !authenticateTried && agentMethod && isAcpAuthRequiredError(message.error)) {
            if (options.authenticate === false) {
              finish({
                config_options: [],
                auth_methods: authMethods,
                session_available: false,
                ...(promptCapabilities ? { prompt_capabilities: promptCapabilities } : {}),
              });
              continue;
            }
            authenticateTried = true;
            authRetryTarget = "cursor_models";
            send({ jsonrpc: "2.0", id: 3, method: "authenticate", params: { methodId: agentMethod.id } });
            continue;
          }
          const modelOption = !message.error ? parseCursorAvailableModels(message.result) : null;
          if (modelOption) {
            finish({
              config_options: [modelOption],
              auth_methods: authMethods,
              session_available: null,
              ...(promptCapabilities ? { prompt_capabilities: promptCapabilities } : {}),
            });
            continue;
          }
          const fallbackReason = message.error
            ? `cursor/list_available_models failed after session/new error: ${JSON.stringify(message.error)}`
            : "cursor/list_available_models returned no selectable models after session/new error";
          const parsed = parseAcpSessionProbeResult(undefined, savedSessionError, authMethods, promptCapabilities);
          if (parsed !== null) onFailure?.(fallbackReason);
          finish(parsed, parsed === null ? fallbackReason : undefined);
          continue;
        }
        if (message.id === 3) {
          if (message.error) {
            // The copy is not logged in on this host: report exactly that, with
            // the methods intact so the Log in button exists.
            finish({
              config_options: [],
              auth_methods: authMethods,
              session_available: false,
              ...(promptCapabilities ? { prompt_capabilities: promptCapabilities } : {}),
            });
            continue;
          }
          if (authRetryTarget === "cursor_models") {
            cursorModelsRequestId = 6;
            requestCursorModels();
            continue;
          }
          sessionRequestId = 4;
          openSession();
        }
      }
    });
    child.on("error", (error) => finish(null, `cannot start ${command}: ${error.message}`));
    child.on("close", (code, signal) => {
      // stderr/stdout data events can be queued immediately after the child's
      // close notification. Give those readable streams one turn to deliver
      // their final diagnostics before resolving the probe.
      setImmediate(() => inconclusive(`exited (${signal ?? `code ${code}`}) before answering${stderrTail()}`));
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          ...(terminalAuthAvailable() ? { auth: { terminal: true } } : {}),
          ...(runtimeKey === "acp_cursor" ? { _meta: { parameterizedModelPicker: true } } : {}),
          session: { configOptions: { boolean: {} } },
        },
        clientInfo: { name: "rainver-host", version: "1" },
      },
    });
  });
}
