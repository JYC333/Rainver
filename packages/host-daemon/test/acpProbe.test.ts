import { describe, expect, it } from 'vitest'
import { parseAcpAuthMethods, parseAcpPromptCapabilities, parseAcpSessionOptions, parseAcpSessionProbeResult } from '../src/acpProbe.js'

describe('ACP authentication method parsing', () => {
  it('normalizes every protocol auth kind without vendor-specific knowledge', () => {
    expect(parseAcpAuthMethods([
      { id: 'browser', name: 'Browser login', description: 'Open the browser' },
      { id: 'device', name: 'Device code', type: 'terminal', args: ['login', '--device'], env: { AUTH_MODE: 'device', BAD: 1 } },
      { id: 'future', name: 'Future', type: 'unknown' },
    ])).toEqual([
      { id: 'browser', name: 'Browser login', description: 'Open the browser', type: 'agent', args: [], env: {} },
      { id: 'device', name: 'Device code', description: null, type: 'terminal', args: ['login', '--device'], env: { AUTH_MODE: 'device' } },
    ])
  })

  it('reports unauthenticated only for auth_required; another session failure keeps the advertised methods with the login state unknown', () => {
    const methods = parseAcpAuthMethods([{ id: 'browser', name: 'Browser' }])
    expect(parseAcpSessionProbeResult(undefined, { code: -32000, data: { reason: 'auth_required' } }, methods))
      .toMatchObject({ session_available: false, auth_methods: [expect.objectContaining({ id: 'browser' })] })
    // The methods are the only login path a registry agent has, and not
    // every agent says auth_required when it is not logged in.
    expect(parseAcpSessionProbeResult(undefined, { code: -32000, message: 'workspace failed' }, methods))
      .toEqual({ config_options: [], auth_methods: methods, session_available: null })
    // With nothing advertised there is nothing to keep: inconclusive.
    expect(parseAcpSessionProbeResult(undefined, { code: -32000, message: 'workspace failed' }, [])).toBeNull()
  })

  it('exposes model choices from a successful anonymous ACP session without calling auth', () => {
    const result = parseAcpSessionProbeResult({
      sessionId: 'anonymous',
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select',
        currentValue: 'free', options: [{ value: 'free', name: 'Free model' }],
      }],
    }, undefined, [])
    expect(result).toMatchObject({
      session_available: true,
      auth_methods: [],
      config_options: [expect.objectContaining({ category: 'model', current_value: 'free' })],
    })
  })
})

describe('ACP session config option parsing', () => {
  it('preserves select groups, unknown categories, and boolean options', () => {
    expect(parseAcpSessionOptions({
      configOptions: [
        {
          id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm2',
          options: [{ name: 'Hosted', options: [{ value: 'm2', name: 'Model 2', description: 'Fast' }] }],
        },
        {
          id: 'turbo', name: 'Turbo', category: 'vendor.fast', type: 'boolean', currentValue: true,
        },
      ],
    })).toEqual({ config_options: [
      {
        id: 'model', name: 'Model', description: null, category: 'model', type: 'select', current_value: 'm2',
        options: [{ value: 'm2', name: 'Model 2', description: 'Fast', group: 'Hosted' }],
      },
      {
        id: 'turbo', name: 'Turbo', description: null, category: 'vendor.fast', type: 'boolean', current_value: true,
      },
    ] })
  })

  it('does not project legacy modes into modern config options', () => {
    expect(parseAcpSessionOptions({ modes: { currentModeId: 'ask', availableModes: [] } }))
      .toEqual({ config_options: [] })
  })
})

describe('ACP prompt capability parsing', () => {
  it('normalizes image and embedded-context support while keeping the ACP baseline resource link', () => {
    expect(parseAcpPromptCapabilities({
      agentCapabilities: {
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      },
    })).toEqual({ image: true, embedded_context: true, resource_link: true })
  })

  it('treats omitted optional prompt variants as explicit unsupported values', () => {
    expect(parseAcpPromptCapabilities({ agentCapabilities: {} }))
      .toEqual({ image: false, embedded_context: false, resource_link: true })
  })
})

describe('probeAcpOptions failure reporting', () => {
  it('names a copy that exits before answering, with its stderr', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const reasons: string[] = []
    // Pipe writes are asynchronous on macOS and Windows: exit from the write
    // callback, or the message is lost before the parent can read it.
    const result = await probeAcpOptions(process.execPath, ['-e', 'process.stderr.write("boom: not logged in", () => process.exit(3))'], {}, process.cwd(), 5_000, r => reasons.push(r))
    expect(result).toBeNull()
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/exited \(code 3\) before answering; stderr: boom: not logged in/)
  })

  it('names a copy whose command cannot be started', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const reasons: string[] = []
    const result = await probeAcpOptions('/nonexistent/rainver-probe-binary', [], {}, process.cwd(), 5_000, r => reasons.push(r))
    expect(result).toBeNull()
    expect(reasons.join('\n')).toMatch(/cannot start \/nonexistent\/rainver-probe-binary/)
  })

  it('names a session that fails for a reason other than auth_required when no auth method was advertised', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const reasons: string[] = []
    // Keep stdin open until the probe sends EOF so asynchronous replies drain.
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { authMethods: [] } }) + "\\n");
        if (msg.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "workspace failed" } }) + "\\n");
      });
    `
    const result = await probeAcpOptions(process.execPath, ['-e', script], {}, process.cwd(), 5_000, r => reasons.push(r))
    expect(result).toBeNull()
    expect(reasons[0]).toMatch(/session\/new failed with a reason other than auth_required and initialize advertised no auth method: .*workspace failed/)
  })
})

describe('probeAcpOptions with an agent that logs itself in on session/new', () => {
  it('keeps the advertised methods when the session request never concludes, so the copy can be logged in', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const reasons: string[] = []
    // Antigravity's shape: initialize advertises Agent-Auth methods; a
    // session/new with no stored credential starts a browser OAuth flow,
    // prints the URL to stderr and waits minutes for the redirect.
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } }) + "\\n");
        if (msg.id === 2) process.stderr.write("Open the following link to authenticate the ACP server: https://accounts.example/auth\\n");
      });
    `
    const result = await probeAcpOptions(process.execPath, ['-e', script], {}, process.cwd(), 2_000, r => reasons.push(r))
    expect(result).toEqual({ config_options: [], auth_methods: [expect.objectContaining({ id: 'oauth-personal', type: 'agent' })], session_available: null })
    expect(reasons[0]).toMatch(/no answer within 2s; stderr: Open the following link.*login methods kept from initialize/)
  })

  it('still yields nothing when the copy exits after advertising no method', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { authMethods: [] } }) + "\\n", () => process.exit(2));
      });
    `
    const result = await probeAcpOptions(process.execPath, ['-e', script], {}, process.cwd(), 5_000)
    expect(result).toBeNull()
  })
})

describe('probeAcpOptions with an agent that stops reading', () => {
  it('reports the closed input instead of ending the daemon', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const reasons: string[] = []
    // Reads the initialize request, closes its input, then answers: the
    // probe's next request is written into a pipe nobody reads (EPIPE).
    const script = `
      process.stdin.once("data", () => {
        process.stdin.destroy();
        require("node:fs").closeSync(0);
        setTimeout(() => process.exit(0), 200);
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { authMethods: [] } }) + "\\n");
      });
    `
    const result = await probeAcpOptions(process.execPath, ['-e', script], {}, process.cwd(), 5_000, r => reasons.push(r))
    expect(result).toBeNull()
    expect(reasons[0]).toMatch(/stdin closed/)
  })
})

describe('probeAcpOptions anonymous model discovery', () => {
  it('reads model choices through session/new without an authenticate call', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\\n");
        if (msg.method === "initialize") return reply({ result: { authMethods: [] } });
        if (msg.method === "authenticate") return reply({ error: { code: -32000, message: "Unexpected authenticate" } });
        if (msg.method === "session/new") return reply({ result: {
          sessionId: "anonymous", configOptions: [{ id: "model", name: "Model", category: "model", type: "select",
            currentValue: "free", options: [{ value: "free", name: "Free model" }] }],
        } });
      });
    `
    const result = await probeAcpOptions(process.execPath, ['-e', script], {}, process.cwd(), 10_000)
    expect(result).toMatchObject({
      session_available: true,
      auth_methods: [],
      config_options: [expect.objectContaining({
        category: 'model', current_value: 'free',
        options: [expect.objectContaining({ value: 'free' })],
      })],
    })
  })
})
describe('probeAcpOptions authentication', () => {
  // A fake Cursor: advertises cursor_login, refuses the first session with the
  // message-only phrasing, accepts authenticate when told to, then opens.
  function fakeAgent(acceptsAuthenticate: boolean): string {
    return `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      let authenticated = false;
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\\n");
        if (msg.method === "initialize") return reply({ result: { authMethods: [{ id: "cursor_login", name: "Cursor Login" }] } });
        if (msg.method === "authenticate") {
          if (${acceptsAuthenticate}) { authenticated = true; return reply({ result: {} }); }
          return reply({ error: { code: -32000, message: "No credentials" } });
        }
        if (msg.method === "session/new") {
          if (!authenticated) return reply({ error: { code: -32000, message: "Authentication required", data: { message: "run 'agent login' first" } } });
          return reply({ result: { sessionId: "s1", configOptions: [] } });
        }
      });
    `
  }

  it('authenticates with the advertised Agent-Auth method and reports a logged-in copy', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const result = await probeAcpOptions(process.execPath, ['-e', fakeAgent(true)], {}, process.cwd(), 10_000)
    expect(result).toMatchObject({ session_available: true, auth_methods: [expect.objectContaining({ id: 'cursor_login' })] })
  })

  it('does not ask an Agent to authenticate when its credential is known to be absent', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    // Antigravity's authenticate is a browser login; a probe must not start
    // one. An authenticate call here exits the fake, which the probe would
    // report as inconclusive rather than "not logged in".
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\\n");
        if (msg.method === "initialize") return reply({ result: { authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } });
        if (msg.method === "authenticate") process.exit(9);
        if (msg.method === "session/new") return reply({ error: { code: -32000, message: "Authentication required", data: { reason: "auth_required" } } });
      });
    `
    const result = await probeAcpOptions(process.execPath, ['-e', script], {}, process.cwd(), 10_000, undefined, undefined, { authenticate: false })
    expect(result).toEqual({ config_options: [], auth_methods: [expect.objectContaining({ id: 'oauth-personal' })], session_available: false })
  })

  it('reports a copy whose authenticate is refused as not logged in, methods intact', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const result = await probeAcpOptions(process.execPath, ['-e', fakeAgent(false)], {}, process.cwd(), 10_000)
    expect(result).toEqual({ config_options: [], auth_methods: [expect.objectContaining({ id: 'cursor_login' })], session_available: false })
  })
})

describe('probeAcpOptions Cursor protocol fixtures (2026.12.15, 2026.12.10, legacy)', () => {
  function fakeCursor(mode: '2026.12.15' | '2026.12.15-auth-first' | '2026.12.15-empty' | '2026.12.10' | 'legacy-variants'): string {
    return `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      let authenticated = ${mode !== '2026.12.15-auth-first'};
      let parameterized = false;
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\\n");
        if (msg.method === "initialize") {
          parameterized = msg.params?.clientCapabilities?._meta?.parameterizedModelPicker === true;
          return reply({
            result: {
              protocolVersion: 1,
              agentCapabilities: { promptCapabilities: { image: true, embeddedContext: false } },
              authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
            },
          });
        }
        if (msg.method === "authenticate") {
          authenticated = true;
          return reply({ result: {} });
        }
        if (msg.method === "session/new") {
          if (!authenticated) return reply({ error: { code: -32000, message: "Authentication required" } });
          if ("${mode}".startsWith("2026.12.15")) {
            return reply({ error: { code: -32600, message: "Workspace Trust Required: untrusted temp dir" } });
          }
          if ("${mode}" === "2026.12.10" && parameterized) {
            return reply({
              result: {
                sessionId: "s-1210",
                configOptions: [
                  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "agent", options: [{ value: "agent", name: "Agent" }] },
                  { id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [
                    { value: "default", name: "Auto" },
                    { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
                  ] },
                ],
              },
            });
          }
          return reply({
            result: {
              sessionId: "s-legacy",
              configOptions: [
                { id: "model", name: "Model", category: "model", type: "select", currentValue: "default[]", options: [
                  { value: "default[]", name: "Auto" },
                  { value: "sonnet-4[thinking=high]", name: "Sonnet 4 Thinking" },
                ] },
              ],
            },
          });
        }
        if (msg.method === "cursor/list_available_models") {
          if (!authenticated) return reply({ error: { code: -32000, message: "Authentication required" } });
          if ("${mode}" === "2026.12.15-empty") return reply({ result: { models: [] } });
          return reply({
            result: {
              models: [
                { value: "default", name: "Auto", configOptions: [] },
                { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", configOptions: [{ id: "thinking", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] }] },
                { value: "gpt-5.2", name: "GPT-5.2", configOptions: [] },
              ],
            },
          });
        }
        return reply({ error: { code: -32601, message: "Method not found: " + msg.method } });
      });
    `
  }

  it('discovers parameterized models via cursor/list_available_models when Cursor 2026.12.15 refuses untrusted temp cwd', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const result = await probeAcpOptions(process.execPath, ['-e', fakeCursor('2026.12.15')], {}, process.cwd(), 10_000, undefined, 'acp_cursor', { authenticate: true })
    expect(result).toMatchObject({
      session_available: null,
      auth_methods: [expect.objectContaining({ id: 'cursor_login' })],
      prompt_capabilities: { image: true, embedded_context: false, resource_link: true },
      config_options: [{
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        current_value: 'default',
        options: [
          { value: 'default', name: 'Auto', description: null, group: null },
          { value: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', description: null, group: null },
          { value: 'gpt-5.2', name: 'GPT-5.2', description: null, group: null },
        ],
      }],
    })
  })

  it('authenticates first when Cursor 2026.12.15 requires cursor_login before workspace trust refusal and model discovery', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const result = await probeAcpOptions(process.execPath, ['-e', fakeCursor('2026.12.15-auth-first')], {}, process.cwd(), 10_000, undefined, 'acp_cursor', { authenticate: true })
    expect(result?.config_options[0]).toMatchObject({
      id: 'model',
      category: 'model',
      options: expect.arrayContaining([expect.objectContaining({ value: 'gpt-5.2' })]),
    })
    expect(result?.session_available).toBeNull()
  })

  it('does not call cursor/list_available_models or authenticate when credentials are known absent', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const result = await probeAcpOptions(process.execPath, ['-e', fakeCursor('2026.12.15-auth-first')], {}, process.cwd(), 10_000, undefined, 'acp_cursor', { authenticate: false })
    expect(result).toMatchObject({
      config_options: [],
      session_available: false,
      auth_methods: [expect.objectContaining({ id: 'cursor_login' })],
    })
  })

  it('never fabricates models when cursor/list_available_models returns empty', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const reasons: string[] = []
    const result = await probeAcpOptions(process.execPath, ['-e', fakeCursor('2026.12.15-empty')], {}, process.cwd(), 10_000, (r) => reasons.push(r), 'acp_cursor', { authenticate: true })
    expect(result).toMatchObject({
      config_options: [],
      session_available: null,
      auth_methods: [expect.objectContaining({ id: 'cursor_login' })],
    })
    expect(reasons.join('\n')).toMatch(/cursor\/list_available_models returned no selectable models/)
  })

  it('keeps Cursor 2026.12.10 parameterized session/new discovery and older pre-parameterized variant discovery working', async () => {
    const { probeAcpOptions } = await import('../src/acpProbe.js')
    const v1210 = await probeAcpOptions(process.execPath, ['-e', fakeCursor('2026.12.10')], {}, process.cwd(), 10_000, undefined, 'acp_cursor', { authenticate: true })
    expect(v1210).toMatchObject({
      session_available: true,
      config_options: expect.arrayContaining([
        expect.objectContaining({ id: 'mode', category: 'mode' }),
        expect.objectContaining({
          id: 'model',
          category: 'model',
          current_value: 'default',
          options: expect.arrayContaining([expect.objectContaining({ value: 'claude-4.5-sonnet' })]),
        }),
      ]),
    })
    const legacy = await probeAcpOptions(process.execPath, ['-e', fakeCursor('legacy-variants')], {}, process.cwd(), 10_000, undefined, 'acp_cursor', { authenticate: true })
    expect(legacy).toMatchObject({
      session_available: true,
      config_options: [expect.objectContaining({
        id: 'model',
        current_value: 'default[]',
        options: expect.arrayContaining([expect.objectContaining({ value: 'default[]' })]),
      })],
    })
  })
})
