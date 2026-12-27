# Runtime Adapter Standard

The runtime adapter standard separates product orchestration from vendor
execution tools.

Rainver owns run lifecycle, accepted Runtime Context Delivery, policy gates, credential
gating, sandbox/worktree governance, artifacts, proposals, and audit/events.
Vendor CLIs such as Claude Code and Codex CLI are local CLI runtime adapters.

`RuntimeAdapterSpec` defines built-in launch, credential, capability, usage and
distribution facts. The code-owned catalog lives in
`server/src/modules/runtimeAdapters/specs.ts`; `AgentRuntimeDefinition` exposes
only selectable ACP runtimes. Runtime adapter database rows are not part of
the product schema. Runtime selection uses the Agent's selected/default
`AgentRuntimeProfile`, which is snapshotted onto each Run.

Do not treat declarative subagent-control or trust metadata as enforcement.
The Host-daemon launch does not apply a server-local deny
configuration; those claims do not raise the effective trust level. Rainver
still owns tool grants, policy decisions and the Host isolation boundary.

Every implemented Agent runtime is a local CLI using ACP. The Server routes
Runs through `AcpRuntimeAdapter` / `AcpController` and the selected Host
daemon; there is no in-process Agent loop or second runtime protocol. The same
daemon contract serves the built-in Server Runtime and paired Hosts, with
strict isolation on the built-in Host and owner-managed execution on paired
Hosts. The application server never spawns a vendor process.

ACP model selectors expose choices, not reliable context-window sizes. Native
CLI Runs therefore retain a server-owned Delivery and bounded optional context
without a fabricated per-model fit gate. The runtime reports actual capacity
failures; Rainver does not infer a window from the model name or maintain a
CLI-specific model table.

**The tool surface is adapter-neutral.** When `run_input.v1` contains tool
grants, the executing side puts the `rainver` command (`packages/agent-cli`)
in front of the Run as an absolute path in `RAINVER_CLI`, writes the Rainver
Work Skill beside it, and appends a pointer to that Skill to the prompt the
runtime is sent. Nothing in that path is keyed on `runtime_key` — an adapter
newly registered from the ACP registry gets the surface with no code added.
Do not add a per-vendor MCP configuration writer for it. The surface is only a transport over
`SystemActionGateway` (`server/src/modules/systemActions/gateway.ts`): registry schemas, capability and
immutable AgentVersion allowlists, policy, approval/proposal behavior,
idempotency, domain executors, and audit remain server-owned.

Use `/api/v1/hosts/:hostId/installations/*` for installing, logging in,
upgrading and rolling back a CLI copy, and `AgentRuntimeDefinition` plus its
`RuntimeAdapterSpec` for runtime semantics. `runtime_key` is the one name a
runtime has on the host wire and in a managed installation's manifest; there is
no second identity field. The `/runtime-adapters` and `/runtime-tools` instance
APIs are not registered. Do not add them.

What a host reports about a copy is non-mutating: its id, version, native
account state, ACP session availability and options, held account names, and
the version kept behind it. ACP `session/new` supplies a generic model
selector when the runtime offers one, including without a native login.
Reading it creates no Run, sandbox, event or model call.

A runtime profile binds a copy by `execution_host_id` + `runtime_installation`;
there is no credential profile to bind, because the copy's login lives on the
host (ADR 0016 §7). Permission bypass is policy controlled and denied before
invocation unless both runtime config and runtime policy allow it under
worktree isolation.

Accepted Runtime Context Delivery is assembled by the Server and projected
into ACP's prompt channel; the Host daemon relays the ACP transport and owns
the runtime process. Runtime context is not copied into the real Project
Folder. Host workspace isolation is enforced by the daemon namespace, for a Run
that has one, and not by the `PathPolicy` used for Rainver-mediated file
operations.

Subscription CLIs are explicit `local_cli` external-egress destinations in the
immutable execution-control snapshot. Preflight and live Delivery authorization
both require the Space external-egress switch and the exact adapter id.
A CLI whose frozen Runtime Profile is `model_provider` is not `local_cli`,
although it runs on a Host: it reaches that Provider only through the
server's provider proxy lease (ADR 0008 §4), so its snapshot records the
Provider as a `model_provider` destination, its `provider_credential_channel`
and the same local/external judgement the lease is issued on
(`policy/executionControlSnapshots.ts`, `runtimeProviderEgressDestination`).
Delivery then checks it against the Run's routed `model_provider_id`. The
record covers the model traffic only. What the Host process itself can reach
is still its trust mode and egress profile.

CLI dispatch carries workspace identity, installation, runtime profile and an
explicit isolation policy over the daemon WebSocket. Strict namespaces enforce
filesystem isolation and fail closed. In them only `none` confines a Run's
network; `default` and `install` are policy and a record through the daemon's
egress proxy. A paired host runs a CLI natively, on the machine's network, except
in its [personal namespaces](../modules/hosts.md#personal-namespaces), which do
not use that proxy.

Verification commands are not CLI dispatch. The verifier sends them as
`command_run` without an isolation policy; which of them get a namespace without
network and which run natively is in the
[verifier catalog](VERIFICATION_ENGINE.md#deterministic-verifier-catalog).

Usage providers are runtime-generic. Adapters without a real probe return
unknown accuracy plus fallback run statistics. A CLI copy's quota is read on
the execution host that holds the copy and the login: Claude Code's through
the vendor OAuth usage API with that copy's credential, Codex's through an RPC
only its own CLI speaks. The server-owned OAuth path reads quota only for
managed subscription Providers. No
quota refresh spawns a vendor CLI in the application-server namespace.

All implemented builtin runtimes speak ACP over stdio. The Server controller
negotiates or resumes sessions and consumes semantic events; the daemon
relays bytes and owns subprocess lifecycle. Host-bound Runs receive the
Server-prepared prompt and work surface over the same ACP path.

To add a builtin runtime, define its canonical `runtime_key`, validated
`RuntimeAdapterSpec`, and `AgentRuntimeDefinition`; it must declare ACP and
pass the implemented-runtime admission checks. Launch, capability discovery,
and option probes derive from those definitions, so the shared Host daemon
needs no per-runtime execution loop. ModelProvider support, where appropriate,
still needs explicit runtime configuration and compatibility tests in
`runs/adapterProviderRequirement.ts` / `runs/remoteProviderBinding.ts`. Use registry
predicates such as `isAcpRuntimeAdapter`; do not create parallel protocol
drivers or a second runtime-identity branch.

A builtin ACP adapter also declares how a *managed* copy is obtained on an
execution host (`distribution: { registry_id }`, resolved against the ACP
registry), where it keeps its state (`credentials.state`: the state-root
variables that relocate it to a per-Agent profile, plus `home_subdir` and
`credential_file` of its login credential — required for host execution)
and, when its CLI has one, how it is logged into from a terminal
(`credentials.login`: PATH command, `managed_command` inside a tree). A
runtime without a login command is logged in through the ACP auth method it
advertises; its credential still lands where `state` says. The server sends
that spec and the daemon handles the login. For a path-dependent account,
declare a reviewed `path_bound_login` layout from `PATH_BOUND_LOGINS`.
The launch carries only the layout name in place of the ordinary file link.
The Host resolves the file set locally and mounts it read-only over private
state. Undeclared layouts cannot supply mount paths. Do not keep a
second login procedure on the server, and do not branch on a runtime key to
decide a state root — the declaration is the one source. See
`modules/hosts.md` "Installations".

An agent from the ACP registry needs no spec at all: enabling it
(`modules/acpAgents`) publishes a dynamic adapter built from the registry
entry plus low-trust, remote-host-only defaults
(`acpAgentRuntimeAdapterSpec`). Write a builtin spec for such an agent only
when it should get more than that — a ModelProvider binding, subagent
lockdown, usage accounting, or an install on the built-in host — each of
which is vendor-specific code, not configuration.
