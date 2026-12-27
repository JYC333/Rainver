# Module: ACP Runtime Adapters

Rainver owns Agent identity, context, policy, tools, Runs and audit. An
Agent's autonomous loop runs in an ACP runtime process launched by an
execution Host daemon. Bounded model calls remain in the Provider subsystem;
they are not Agent runtime adapters.

## Conversation events

All built-in and Registry ACP Agents share the same tool/output normalizer and
Turn presentation. The ACP client advertises display-only terminal output
and session notices, and accepts standard ACP plans; client-side terminal execution and filesystem RPC
remain disabled. Tool updates retain exit/signal/error evidence, file locations
and bounded step diffs in the canonical thread event. Missing output is a
capability gap, never a derived failed status. Technical stderr stays in the
diagnostic disclosure, while authoritative Run failures and typed warning/error
notices remain visible. See [Conversation](../architecture/CONVERSATION.md).

The Host and managed event normalizers recognize a successful reissue of a
failed read when they observe matching complete input in the same native
session and the earlier call was already terminal. The comparison supports
native read, search and fetch events and direct `$RAINVER_CLI call` invocations
of registered queries with inline JSON, using the action registry to exclude
writes. The normalizers compare bounded, keyed input fingerprints in memory
before private-tool redaction. They persist only the call IDs resolved by a
successful retry, never fingerprints, commands, queries or page tokens as
retry evidence. Shell composition, file/stdin arguments and overlapping calls
do not establish a retry.

## Runtime identity and registry

`AgentRuntimeProfile.runtime_key` is the Agent deployment choice. It resolves
through the code-owned runtime registry to an `AgentRuntimeDefinition`.
`RuntimeAdapterSpec` (`runtimeAdapters/specs.ts`) is the authoring catalog and
carries the implementation facts admission, Host installation and process
launch need; `AgentRuntimeDefinition` (`runtimeAdapters/runtimeDefinitions.ts`)
is the narrow ACP-facing projection of that catalog — `runtime_key`, display
name, protocol, supported backend modes — and is what Profile admission,
routing and dispatch read. A projection, not a second Agent authority, and no
execution logic lives there. `getAgentRuntimeDefinition` returns a definition
only for an ACP-backed, implemented runtime, so `isRunnableAgentRuntime` is
exactly "it has a definition"; there is no separate implementation check to
keep in step.

| Runtime key | Current status | ACP launch | Backend modes |
|---|---|---|---|
| `opencode` | implemented | `opencode acp` | ModelProvider proxy, or Host-native login with 1.x ([2.x cannot share it](hosts.md#embedded-logins-opencode-2x)) |
| `claude_code` | implemented | managed `claude-agent-acp` distribution | Host-native login |
| `codex_cli` | implemented | managed `codex-acp` distribution | Host-native login |

OpenCode launches without a CLI working-directory flag. Both capability probes
and Runs set the process working directory and pass `cwd` in ACP session requests.

Beside these builtins, each ACP registry agent an instance admin enables in
`modules/acpAgents` is published as a dynamic adapter `acp_<id>`
(`runtimeAdapters/dynamicSpecs.ts`): implemented, ACP, `remote_host_only`, and
`credential_mode: cli_profile`, so it is a selectable runtime with Host-native
login only. The ACP Agent list loads installation hosts for enabled adapters
in one query and excludes revoked hosts. Only nonempty installation arrays
count. Disabling an adapter uses the same check for remaining installations.

ACP installation and authentication do not describe private session storage.
Registry adapters declare verified state selectors and login locations in
`acpAgents/stateBoundaries.ts`. MiniMax Code uses the shared path-bound login
mechanism because the account identity depends on the absolute login path.
See [Host login lifecycle](hosts.md#login-state-one-per-host--installation)
for Linux requirements and renewal limits. A runtime is offered
[several accounts](hosts.md#several-accounts-for-one-copy) only when it is listed in
`NATIVE_ACCOUNT_RUNTIMES`, after its login is shown to stay in the directory Rainver chooses. Antigravity is listed, but
each Host decides whether that holds there.

Antigravity (`acp_antigravity_acp`) uses the official Google CLI’s `agy acp`
entrypoint over ACP v1. Its install/update catalog comes from Google’s CLI
platform manifests, including SHA-512 verification. The Host translates its
Rainver profile selector to `--gemini-dir`, links only the CLI's own
[login files](hosts.md#antigravity-login-files), and delivers skills through the official discovery manifest. Models and
configuration options remain runtime-reported; Rainver does not impersonate
another editor to unlock model access.

Gemini CLI, generic `custom`, and `capability` entries are not selectable ACP
Agent runtimes. In particular, `model_api` and `ts_agent_host` are not runtime
definitions.

There is one Rainver Agent execution implementation:
`AcpRuntimeAdapter` constructs the shared `AcpController` in
`runs/cliConversationProtocol.ts`. The controller negotiates ACP, creates or
resumes a session, sends prompts, consumes protocol events, handles permission
requests through Rainver's policy path, and reports terminal results. Vendor
specificities belong in the runtime specification/configuration or the Host's
installation distribution, not in parallel Rainver Agent loops. Claude,
Codex, and OpenCode all use ACP; Claude stream-JSON and Codex app-server are
not current execution protocols.

Codex and Claude ACP bridges are repository-managed dependencies. The release
catalog in `packages/protocol/src/acpAdapters.json` names the approved packages;
`pnpm-lock.yaml` records the reproducible dependency graph. Installation and
release preparation verify the catalog against installed packages. Scheduled CI
resolves stable candidates and exercises the current contracts. Tested updates
ship with Rainver and Host releases.

Both personal and managed CLI copies use the Host release's bridge. Managed
native CLIs update independently through a fixed npm recipe, staged version
verification and isolated ACP initialization. Promotion changes the managed
manifest atomically and retains one native CLI rollback target. Login HOME,
installation identity and conversation bindings stay stable. OpenCode and
Registry Agent packages retain their explicit installation lifecycle.

Negotiated identity is bounded to name, version, wire version and supported
capabilities; raw vendor account metadata is not persisted. Completion/usage
metadata records the actual wrapper version and native CLI version separately
from the selected installation. Reported per-model rows can be recorded even
when the wrapper omits aggregate token usage. Model attribution prefers reported per-model
`_meta.quota.model_usage` rows, then reported actual model identity and a
concrete selection. When a Run mixes named and unattributed usage across prompts, it keeps a
separate unknown-model bucket. A wholly unattributed Run keeps its aggregate.
`default` remains unknown, never a model name. Claude model
IDs retain release suffixes; a changed suffix is a distinct ledger model.
Codex quota input is already uncached and must not be reduced a second time.
Claude subagent model rows need not sum to parent prompt usage.

Usage Provider groups distinguish native CLI sources by `runtime_key` and keep
actual ModelProvider bindings as their Provider group. Source selectors such as
`cli:codex_cli` work in the Provider filter without creating Provider records.
Event `provider_display_name` includes the CLI name for native usage and the
actual Provider plus the CLI name for proxy usage. These are read projections
over the existing ledger, including historical events; token data is unchanged.

Current Claude/Codex wrappers advertise `_meta.steering.supported` on the
initialize result. Rainver enables active-turn input only for a verified
idle-safe extension contract. It sends `_session/steering` with
`_meta.steering.idleBehavior: "promptRequired"`; an ended turn cannot start an
unowned turn. An unverified idle-safe contract remains unavailable.
The owner/instructor's explicit additional instruction is saved as a canonical
conversation message and pending `run.live_input` command event, then compiled
through Runtime Context with fresh Delivery authority. The exact physical
Delivery binding must still match. Accepted, rejected and unconfirmed outcomes
are acknowledged and audited. One submission is in flight; a lost acknowledgement
never causes an automatic resend. Ordinary Room FIFO messages are unchanged.

An ACP CLI without that extension gets the input as a second `session/prompt`
in the same session, sent at once (`cliConversationProtocol.ts`). What it does
with the work in progress is its own behaviour: it may cancel the earlier prompt
and go on with the new one, or answer both. One that refuses a second prompt
while busy gets the input as soon as its current prompt ends, in the same Run.
A native steer answered `promptRequired` is likewise submitted as the Run's
next prompt. The Run ends when every prompt it submitted has.

The shared controller projects auth-state kinds, compaction transitions,
OpenCode native retry deadlines and declared native subagent lifecycle into
bounded status events. These are informational: no account detail is stored,
no second retry loop is started, and native children are not Rainver Agents.
Only the root and explicitly declared child sessions are accepted. The host
thread records bounded child tasks, assistant text and status observations with
a per-session grouping key. Child tools keep the same key on their normalized
tool activity. The parent Turn projects one expandable work item per child;
legacy adapters that report ordinary tools retain ordinary tool rows. Child
text never becomes the parent's answer. The work item shows the latest reported
task and a bounded record of child replies, flushed at status changes, follow-up
tasks, and Run finalization. Declared running/background children keep
the process alive after the parent response; Stop cancels the existing process
group. No independent background scheduler or ACP v2 migration is introduced. Claude currently gates some child-session behavior behind its AIR integration; Rainver advertises the standard client capability and does not impersonate AIR.

Current limitations: declared child-session permission requests still pass
through the root-only permission check, and unknown/absent child work states
and error stop reasons are not fully projected. These can fail or retain a
Run; the native subagent integration is partial. Compaction summaries and the
capability descriptor also need completion. Ordinary per-Run process shutdown
prevents the upstream idle-compaction timer from remaining active between
turns. Restart does not resolve these limitations.

The shared controller accepts non-message session metadata while a known
session is being resumed, between context and current-user prompts, or just
after a prompt response. Resume metadata does not acknowledge the resume or
start a prompt: the controller still waits for the matching response, and a
resume error still fails the handshake. Message and thought chunks remain
confined to an active prompt and updates from another session are rejected.

Runtime stderr is preserved as diagnostic events across chunk boundaries,
including the final unterminated line. Runtime state uses structured ACP
notifications rather than vendor-log suppression filters.

Model picker values are not necessarily all the model identifiers an adapter
accepts. The Claude adapter also resolves aliases in `session/set_config_option`
(for example, `fable` to a canonical model id). Its spec declares
`model.acp_model_aliases`; the shared controller sends an unlisted model alias
to that adapter and waits for a successful response with a canonical picker
value before prompting. A picker value alone does not prove the alias was
honoured — an adapter that ignores an unknown alias echoes its unchanged
default. For a strict selection, the response must name the alias (the
choice’s display name, or a dash-separated word of its canonical id such as
`fable` in `claude-fable-5-1`). Host-native conversations require acknowledgement of named model choices
before sending the prompt. Without a named selection, the CLI or ACP session
owns the model. Rainver sends the symbolic `default` choice only when the
live adapter advertises it, and uses the concrete value returned by the
adapter for attribution. An adapter without a default option keeps its
current model, including when resuming a session. Selections
that allow fallback can also accept a changed value as acknowledgement and
otherwise keep the runtime default with a dropped-selection notice. Usage attribution uses that returned value. Rainver
does not keep its own alias map. Explicit picker selections still require an
exact acknowledgement, as do non-model options; other runtimes retain exact
validation unless their spec declares alias support. An already-current value
can be retained even when the picker omits it, as can happen on session resume.
A resumed session that may not change models now (a full context,
`allow_resumed_model_change: false`) and already stands on the one advertised
choice the requested alias names — the adapter resolved that alias to it on an
earlier turn — is resumed as it is, attributed to that value, instead of being
held for a handoff every turn; an alias that names no or several advertised
choices is still held (ADR 0034 §4). The same holds between the symbolic
`default` and a concrete choice when the `default` choice's description is the
display name of exactly that one other choice: the Claude adapter reports
`default` for a resumed session on the model `default` stands for, whichever
choice it was started with.
Codex resumes a thread on its own configured model and reports that one, not
the one the thread ran on. `canApplyConversationModel` therefore allows an
unattended Run to set the requested model when it is exactly the model the
runtime reported to the last launch that prompted this session, on the Host's
own login and without a fallback: the session is set back, not switched.
Launches that failed before their prompt are passed over. Runtimes with model
aliases are excluded, because an alias can name another model later.
Rainver's `initialize` opts into boolean session options, so an adapter may
advertise a toggle (Codex `fast-mode`, Claude `fast`) as `type: "boolean"`;
the controller then sets it as `{ type: "boolean", value }`, the protocol's
discriminated request shape, which schema-validating adapters require.

Interactive requests from the runtime. There is no "ask the person and
suspend" tool: an Agent asks by ending its turn with the question, and the
vendor session keeps its working state for the answer, which is the person's
next message. A vendor CLI's own interactive question is translated into that
shape rather than approved or treated as a failure. A
`session/request_permission` is a tool permission and is pre-authorized
through `runPermissionPolicy.ts`, unless the runtime's
`RuntimeAdapterSpec.interaction.question_detector` says that shape is a
question (Claude Code: a request naming no `toolCall`). A question — that, an
`elicitation/create` form, or any other interactive method except the
capability-gated `fs/*` and `terminal/*`, which still refuse and fail the Run —
is answered with the protocol's cancel (`cancelled` outcome, `action:
"cancel"`, or a `-32601` refusal), preceded by `session/cancel`; the prompt then
completes on whatever stop reason or error it ends with, and the controller's
result carries `asked_user: { question, options }` (`runs/vendorQuestion.ts`
reads the form). The Run succeeds; see CONVERSATION.md for the reply. The
detector's `form_elicitation` also makes the controller advertise
`clientCapabilities.elicitation.form`, which is what makes Claude Code offer
AskUserQuestion and Codex's `request_user_input` reach the client at all
(the current Claude/Codex wrappers); OpenCode declares
nothing and is not offered it. Room execution rules tell the Agent to ask by
replying instead (`ASK_THE_PERSON_POLICY`). Per-runtime question shapes on a
real host are an open acceptance item in `tasks/deferred-register.md`.

## Run and Host boundary

ACP JSON-RPC failures retain bounded, redacted human diagnostics from the
wrapper and its known `data` fields through `runtimeAdapters/acpFailure.ts`.
Claude's typed `startupFailureReason` distinguishes authentication from workspace/proxy configuration failures. Codex's `codexErrorInfo` and Claude's
native `errorKind` or API error types distinguish subscription exhaustion,
authentication, rate limits, and known transient failures. Raw vendor payloads
are not persisted. An opaque
`-32603` alone is not evidence of a transient failure; `-32000` alone is not
evidence of authentication failure. Authentication is non-retryable
`runtime_auth_required`, or `runtime_account_verification_required` when
Antigravity's whole reply is `⚠ Verification Required`: Google wants the account
verified, so signing in again does not help, and the Host is asked for a new
reading, which holds the link. Known rate/transient failures use the existing bounded
Supervisor policy. A quota/auth/rate/transient refusal during resume preserves
the stored native session; an invalid resume still clears it.

Evidence optionally includes the failing ACP phase and elapsed milliseconds in
that phase. Startup timing begins when initialize is sent, excluding the Host's
workspace queue. A failed controller ignores late frames while its process
drains; a late error cannot overwrite a completed prompt. Failed adapter results
also carry `runtime_target` (Host, runtime, exact installation and backend mode)
into the Run/attempt error evidence, with no native session id or credential.
Failure evidence and optional measurements use the shared protocol schemas.

Before ACP starts, an isolated Claude subscription launch can finish with a
typed Host login failure. A rejected login maps to `runtime_auth_required`
for the selected installation. A temporary renewal failure maps to
`adapter_runtime_error` and the same bounded retry policy as other transient
failures. Neither result discards the saved native session. The
[Host login lifecycle](hosts.md#login-state-one-per-host--installation) owns
renewal and supplies the diagnostic outcome without vendor output.

`packages/host-daemon/test/acpConformance.test.ts` launches the actual resolved
Codex and Claude ACP packages with isolated HOME/config roots and fake native
processes. It reads back model and mode changes, runs synthetic turns, validates per-model usage, consecutive-turn deltas and idle-safe steering, and inherits no ambient credentials or real inference access. CI runs it with the packaged shutdown tests. Scheduled/manual CI resolves current stable candidates every six hours and runs the same contract tests. A local frozen install retains the tested lockfile snapshot. These checks do not validate live account login or upstream
inference availability.

The thread projection suppresses identical bounded tool snapshots by call id;
changed progress, prose boundaries and final outputs remain observable. Late
nonterminal progress cannot reopen a terminal tool call. The semantic event
projection publishes each call's start and each unchanged terminal status once;
replayed full tool frames cannot reopen a terminal call. A repeated-progress
fixture measures 1,002 input frames as three stored tool events (start, changed
progress, completion), rather than 1,002; this is synthetic evidence, not a
production throughput benchmark.

Terminal subscription refusals also use spec-declared text, including Claude's
`session limit` and `5-hour limit` wording. Antigravity can complete a prompt and exit zero with
its quota refusal as the entire reply. The adapter recognizes the known
warning template after one completed, text-only prompt, with no earlier
assistant message, tool work or reported generated tokens. The attempt
preserves the zero exit code and records the notice as quota failure evidence.
The reported reset countdown
uses the same validated time bounds as other runtimes. The refusal stays
with its Run even when the Antigravity quota probe is unavailable, so it
cannot create an account-wide hold on its own. Valid structured reset
instants take priority.
`runtimeAdapters/quotaReset.ts` reads spec-declared epochs, explicit delays,
and local reset clocks. Codex's unzoned `try again at 7:10 PM` requires the
executing Host's optional completion `time_zone`; an explicit vendor timezone
takes precedence. The daemon pins the CLI's `TZ` to the reported zone. Older
Hosts remain compatible but cannot disambiguate an unzoned clock. `Intl`
supplies timezone/DST rules, never the server's local zone. Unknown reset prose,
invalid zones and out-of-window timestamps stay unknown. The Supervisor may
park the next physical attempt at the existing subscription gate; see
[Runs and outputs](../architecture/RUNS_AND_OUTPUTS.md#attempts-cancellation-and-supervision).
A runtime that is itself still waiting has not returned a terminal refusal,
so Rainver never creates a concurrent successor. There is no extra vendor
agent loop or native-terminal configuration change.

Reuse / Dependency Check:
- Existing capability: Run Supervisor/attempts, quota gate and minute scheduler, shared Run commands.
- Installed dependencies: existing PostgreSQL/transaction helpers and Zod; native Date/Intl for reset instants.
- External option: OpenHands SDK's ACP error extraction, classification and adapter conformance patterns were evaluated ([source snapshot](https://github.com/OpenHands/software-agent-sdk/tree/232d0b05fa5cd798c9c827d1a1c1aafa541757ad)). Reuse the diagnostic pattern; retain Rainver's redaction, native Host login and single retry authority.
- Approach: extend these existing mechanisms, with no new dependency or migration.
- Reason: one durable admission and cancellation authority prevents competing retry engines.

1. Run creation identifies the Agent and immutable AgentVersion constraints.
   It records a requested Profile when one is explicit; otherwise routing
   selects among that Agent's eligible Profiles.
2. The router checks Profile enablement, ACP implementation, Provider/credential
   eligibility, Host/installation, capabilities, execution mode, isolation,
   workspace and trust. The selected Profile, `runtime_key`, and immutable
   Profile snapshot are stamped before dispatch.
3. The Server prepares and audits Runtime Context Delivery, then sends the Run
   and ACP inputs to the selected Host daemon. Its semantic sections are
   projected into ACP's single user-prompt channel; ACP does not define a
   separate system-message channel. The daemon resolves the installed copy on
   its own machine and owns subprocess lifecycle. The Server does not resolve a
   vendor binary path or add a second direct Agent subprocess path.
4. The daemon returns ACP events and terminal state over the host execution
   protocol. Rainver retains Run finalization, cancellation/recovery,
   artifacts, usage, tool authorization and audit ownership.

At the attempt bind, the composed Run policy calls `agents/noteRecall.ts` to add at most one related Note from
the current Space to the ACP reference section. Topic terms come from the
assigned task (`noteRecallTopicTerms`): request, approval, question and
discourse words are dropped, identifier-like words rank first, and the six
most specific search the authorized Notes. A term many found Notes share adds
less to a Note's rank. A staged delegation task is expanded under the launch's live
authorization and used in memory. A withheld or unresolved fragment skips
recall for that task. Generic follow-ups produce no search terms. The live launch destination
and the same reader as an explicit Note request govern release. The
transaction records the selector, model delivery, lineage and Agent read.

Within the chosen Note, `agents/noteRecallPassage.ts` scores paragraphs
(long ones sentence by sentence) by the topic terms they cover, each term
weighted by its rarity in that Note, so one generic word cannot steer the
passage. The best unit and up to two others scoring at least half as well
seed at most three excerpts; such a unit directly before or after another seed
(the next paragraph on the same subject) joins that excerpt instead of being
dropped, still using one of the three seed places, so a word every paragraph
shares cannot chain the Note together. An excerpt grows only into neighbouring text it
depends on, never to fill the budget: the rest of a hard-cut sentence, a
same-paragraph sentence that also holds a topic term, the sentence before one
that opens by referring back (`这`/`该`/`this`/`however`…), a following
sentence or paragraph that opens with a reason, condition, limit, contrast,
next step or back-reference (`因为`/`仅`/`除非`/`only`/`unless`/`next`…), a
heading paragraph directly above, and the body after a heading or `:` lead-in.
A unit that opens by naming its subject (a topic term, or the leading name its
neighbour also opens with, as in `AmberSignal 仅适用于…`) is judged by the words
after that name, in both directions.
Growth runs from the primary excerpt first and keeps every excerpt within the
800-character text budget; unrelated text around a hit is left out. A short
paragraph (at most 240 characters) is one unit and arrives whole.
A sentence too long for one unit is hard-cut, but never inside a
topic term, a surrogate pair or a combining sequence. One gated `notes.get`
read of the same Note version spans them (at most 8,000 characters). The span
is planned with the gate's own cut (`notePassageRange`: block spans and
escaped text can end a read early), so excerpts the read would not reach give
way — those after the primary first — and a primary the gate still cuts ends
there, starting at its best paragraph if needed. Each excerpt is cut from the
released text and kept only if it holds a topic term by itself; a read that
does not hold the primary omits the Note rather than send a secondary in its
place. The eight block spans go to the primary excerpt first. A single excerpt keeps the
original `text`/`text_offset`/`blocks` shape; several are sent as `excerpts`,
each with its own offsets and blocks. All excerpts together are limited to
800 text characters and the serialized reference to 2,400 characters. If every
excerpt does not fit the serialized or prompt limit, the primary excerpt alone
is tried before the Note is omitted; an omission's trace ranges are those of
the excerpts last serialized, not the wider read. The receipt keeps the read
selector and adds the delivered `note_recall_ranges`.
The adapter checks the final prompt budget including headers. An optional
read failure rolls back to its savepoint and omits the passage. The optional
read skips a busy audience or Session row. Bind retries
discard the prior candidate. The reference contains no executable authority.
Bounded candidate, omission, and passage-truncation metrics from `noteRecall.ts`
plus factual ACP dispatch stage evidence (`last_confirmed_stage`, section
lengths, and hashes — never bodies, titles, or search terms) flow into the Run's
authorized `context_trace` on `GET /api/v1/runs/{id}/trace`.

A spec may declare `invocation.max_prompt_chars`, the most text one ACP
prompt may carry when the runtime refuses anything longer (Codex: 1,048,576,
its app-server's limit; codex-acp reports a refusal only as "Internal
error"). Before launch `runs/promptInputLimit.ts` counts each prompt's text
and embedded text resources; an oversized turn is not dispatched and fails as
`runtime_input_too_large` with both sizes in its message and a diagnostic
thread event, whatever put the text there. The code is not retryable: the
same prompt fails again. Specs without a stated limit are not checked.

The shared controller counts ACP prompts and records context occupancy/capacity.
Neither is an internal model-call count. `usage_updates` and
`usage_updates_used_total` are counts and sums of occupancy **samples**;
notifications can repeat or reset at compaction, so their sum is not token
spend or processed context volume. Prompt-result token usage is whole-turn for
current Claude/OpenCode and Codex 2.5+. Missing, unverified, preview or
future-major Codex identities have `unknown` scope. The writer exposes only
whole-attempt or unknown scope. This is derived from actual wrapper identity,
not a static per-runtime flag.

Native Claude ACP 0.101.0 can additionally supply SDK result receipts while
the prompt is in flight. The controller consumes numeric usage for its own
session, deduplicates receipts and withholds the raw payload from event
projection. A matching standard prompt result remains the aggregate. A
receipt supplies a confirmed one-hour write subset or fallback counts when
the prompt ends without a standard result. Timed-out turns retain measured
counts. A killed process or lost controller with no recoverable receipt still
has unknown usage. Context occupancy measures the session size at a point in time.
Unreported model calls remain unknown, including vendor helper/title calls.

For native Claude ACP 0.101.0, the adapter checkpoints cumulative numeric
receipts on the running adapter step, fenced by attempt and launch. A
standard prompt result replaces that prompt's SDK counts. The final result
remains the normal accounting source. Recovery after confirmed controller
loss can record the last checkpoint once with unknown scope if that attempt
has no ledger entry. Provider-bound launches retain proxy accounting.

Delegated ACP launches emit a thread warning at 100 distinct tool starts and
each doubling. Repeated updates for one tool call count once.
Across Host ACP launches, three consecutive matching read, search or command
cycles (one or two operations per cycle) produce one notice per streak.
Only in-memory hashes of visible inputs, outcomes and results are compared.
The next wait continuation for the direct parent can use the recorded
signal to request a narrower check or a different diagnosis. Required checks
and stop controls are unchanged. Per-launch `cli_usage` diagnostics include
`tool_starts`, `repeated_tool_sequences`, and on resume
`omitted_history_items` and `omitted_prefix_chars`. A launch split across
model rows has the same diagnostics on each row. Count each launch once.

Native Claude's validated root result can establish `cache_ttl_seconds`
from positive, reconciled 5-minute and 1-hour writes. Mixed writes use
5 minutes. For delegated follow-ups at 200,000 context tokens or more,
a matching successful session receipt can select fresh placement after
5 minutes or 54 minutes respectively, measured from completion. Unknown
durations leave normal eligibility unchanged. This adapts Orca's
[idle compaction](https://github.com/stablyai/orca/blob/e28abbea41d3c783cafb7c9104f0d104d2fd53f9/src/main/native-chat/agent-session-wire/recovery/structured-agent-session-idle-compaction.ts)
to short-lived launches. Rainver evaluates the next authorized delegation
without running an idle prompt or resetting the conversation. The timing
is a heuristic. Only provider receipts establish actual token counts.

Cursor CLI 2026.11.22's ACP prompt implementation returns a stop reason
without turn usage. The same release can emit optional usage in CLI print
mode, a separate execution entry point. Cursor SDK also exposes per-turn
usage for SDK-owned runs. Cursor keeps its ACP Room execution path and
reports unknown usage when the turn carries no token counts. Per-Run usage must
come from that same execution. The subscription meter is a billing-cycle
observation for display and refresh.
A spec's `usage.prompt_cache_ttl_seconds` drives the preflight notice,
[account choice and the idle summary](rooms.md#conversation-accounts). Claude Code
declares 60 minutes and Codex 30 (OpenAI's minimum since GPT-5.6).
The accepted Gateway plan's numeric allocation estimate is diagnostic; vendor
transcripts are never read to guess missing measurements. History is not
rewritten by this upgrade. See [execution accounting](../architecture/EXECUTION_MODEL.md).

The built-in Server Runtime is an execution Host using the same daemon protocol
as a paired Host. Its managed OpenCode distribution follows stable Registry discovery and Server lifecycle policy; paired Host installs and upgrades
remain explicit Host-owner actions. A runtime that is not installed, healthy,
or reported by its Host fails admission/launch rather than silently switching
to another copy.

ACP Agent Runs have no default elapsed-time budget, and the legacy
AgentVersion `max_run_time_seconds` and adapter `timeout` values never limit
them. An explicitly set limit is enforced: the Run contract's
`max_duration_seconds` or a dispatch's `timeout_ms`, the shorter of the two,
stops the attempt server-side through the normal stop path and fails it as
`run_timed_out` (`runs/runTimeLimit.ts`; `modules/hosts.md`, "no default
whole-run time budget"). The launch frame sends no deadline, and the daemon
ignores launch deadlines. Explicit stop, runtime completion/failure and
connection loss still apply. Silence after launch (300 seconds by default, configured through
the legacy `stall_timeout_seconds` option) produces one neutral waiting notice
per Run. It never terminates execution, reports failure, or invalidates a stored
session. Both stdout and stderr count as output; queued processes do not trigger
this notice. The observation timer is cleared on completion or failure.

Cursor can acknowledge the end of the turn and keep its ACP process running
after stdin closes. The control plane sends EOF for that specific launch. If
the process remains alive for five seconds after EOF, the Host reuses its
ordinary process-group termination and completion flow. The Run keeps its
completed ACP result when the Host confirms this cleanup and delivers its
outputs successfully. An active prompt continues under the normal Run policy.

Run tools use the private Host bridge and the existing authenticated Host
WebSocket. On file-bridge platforms, the Host adds only the current launch's
directory to negotiated ACP `additionalDirectories`, including on resume.
See [System Actions](../architecture/SYSTEM_ACTIONS.md) for authority and
limits.

## Credentials and backend modes

`runtime_native` uses the runtime's own provider/account state on its execution
Host, when a selected model needs one. ACP `session/new` can also succeed with
no native login and advertise model-category `configOptions`; the shared
conversation selector offers those choices without a vendor-specific model
catalog. `logged_in` remains account state, while ACP session availability is
reported separately. Server native state is instance-wide; paired-Host native
state belongs to that Host's owner. This sharing must be disclosed for the
Server Runtime.

`model_provider` is supported only by runtimes whose registry definition
declares it. The declaration is the spec's `credentials.credential_mode`:
`cli_profile_or_model_provider` yields `supports_model_provider: true`, and
plain `cli_profile` does not. `supportsRuntimeBackendMode` is the only reader
of that fact and the only backend-mode authority; `RuntimeAdapterSpec.model`
carries model-override and rendering facts alone, with no second answer to the
same question (B58). **Today that is OpenCode alone.** Claude Code and
Codex CLI declare `cli_profile`, so their definitions report
`supports_model_provider: false` and `assertBackendModeBinding` answers a
`model_provider` Profile for them with 422 — they run on the Host's own vendor
login. A `model_provider` Profile must name an enabled Provider granted to the Space, an
explicit model, and an execution Host with an installation; either Host kind
qualifies, because the daemon receives a proxy lease address rather than a key
(`assertProviderExecutionTarget`, `hostProviderProxyBaseUrl`). The Server
authorizes each spend and issues that short-lived lease; runtime-specific proxy
configuration contains only the lease, never the upstream secret. ACP itself
grants no Provider compatibility.

Which endpoint and proxy route a binding uses is the spec's
`model.provider_api`. OpenCode declares `vendor`: the binding follows the bound
Provider's vendor protocol (`providers/vendors.ts`), resolved by
`runs/adapterProviderRequirement.ts`. An `anthropic_messages` vendor binds on
its `claude_compatible_base_url` with an `anthropic`-route lease and is
registered in OpenCode as `@ai-sdk/anthropic` (so OpenCode applies its own
Anthropic prompt-cache breakpoints); an `openai_completions` vendor binds on
its `openai_compatible_base_url` with an `openai`-route lease as
`@ai-sdk/openai-compatible`. Any other protocol is refused
(`provider_protocol_unsupported`) before a lease is minted. The OpenCode
provider id is `rainver_provider` either way, with one exception
(`runs/opencodeProviderConfig.ts` `openCodeProviderId`): a Provider recorded as
`minimax` whose Claude-compatible URL is an official MiniMax Anthropic root
(`providers/miniMaxEndpoints.ts`: `https://api.minimax.io/anthropic` →
`minimax`; `https://api.minimax.cn/anthropic` and the legacy
`https://api.minimaxi.com/anthropic` → `minimax-cn`; optional `/v1`), bound to
a `MiniMax-M*` model, is declared as OpenCode's built-in provider of that
region. Its block carries only the lease URL (`/v1` added, as for any
Anthropic route) and the lease token, no `npm`, and the document sets
`enabled_providers` to that one id, so OpenCode's free hosted models and other
registry providers are not offered in that session. The proxy still forwards
to the Provider's own URL; no other upstream, region or direct connection is
introduced, and the display name and key are never read. Custom or gateway
URLs, the OpenAI-compatible root, other vendors and other models keep
`rainver_provider` unchanged. The config, the ACP model selection
(`RemoteProviderBinding.runtime_model`, used by Runs and runtime trials) and a
conversation's saved choice (`rainver_provider/` or that built-in prefix; the
bare model must still be one the service offers) use the same id. OpenCode
2.5.1 lists its built-in catalog for that provider (its `whitelist` does not
narrow the ACP list), so a listed model the service does not offer is refused
when the conversation setting is saved or the Run is launched. Retrieval egress classification
(`runtimeProviderEgressDestination`) reads the same resolution. An OpenCode
profile bound to an Anthropic-protocol Provider that has
only an OpenAI-compatible URL fails its dispatch with
`claude_compatible_base_url_required` and is greyed out in the Provider
selector; add the Provider's Claude-compatible URL or bind a
different Provider. Nothing rewrites such a binding automatically.

Provider authorization, credential spend, network policy and lease lifecycle
remain owned by `server/src/modules/providers/`. Bounded generation such as
classification or reranking uses ProviderTask policy and usage accounting.
Formal bounded operations needing Run lifecycle use `execution_kind =
provider_task` with ProviderTask control/delivery/snapshot refs; no Agent or
Runtime Profile is fabricated.

## Runtime options and safety

Runtime-specific launch or permission options belong to the Agent's Runtime
Profile, not AgentVersion. AgentVersion remains the authority for behavior and
constraints such as risk, capabilities, tool permissions and output policy.
Live policy, workspace isolation, Host trust and call-time System Action
authorization can narrow execution; runtime selection never grants tools.

The registry declares ACP command/distribution, credential mode, sandbox and
workspace requirements, model/backend support, cancellation and observation
facts. The CLI’s effective configuration controls native subagent availability.
External permissions are mediated by Rainver's controller
and policy/tool gateways, not delegated to an independent server-side Agent
loop.

Runtime sessions and continuations are scoped by the owning Conversation or
Host thread. Run snapshots preserve the selected runtime identity and backend
for audit; edits to a live Profile cannot rebind existing Conversation state.

Conversation tool results retain the execution-reported state for audit. When a
failed tool result contains a parsed nonzero process exit code, the conversation
shows the numeric exit code with neutral styling and explains that it may mean
no matches, differences, or command failure. It does not infer success from a
command name or downgrade the Run's terminal failure. Tool failures without a
process exit code keep their error indicator.

### Model observation

After all requested options have been acknowledged, the shared ACP controller
reports the model-category option's current value at prompt dispatch and on
subsequent in-prompt option updates. Missing requested model options fail before
prompting rather than silently using a default. The adapter serializes these
observations to `runs.model_override_json.runtime_reported_model`, clearing the
previous attempt's report before launch. `default` and absent reports remain
unknown; a request or a Provider binding alone is not runtime confirmation.
Run/Turn read models expose requested and reported values separately. This
identifies what ACP reports, not an independently verified upstream model when
the adapter exposes only an alias.

`runtime_reported_model` is a display observation, never a judgment of which
model answered: at prompt dispatch it is the option's echo. Rainver does not
prove the answering model. What it acts on is the runtime's own explicit report
of a fallback: a main-session `notice` (fields on the update itself, or under
`notice`) whose title matches the regular expression the runtime's adapter
catalog entry declares (`model.model_fallback_notice.notice_title`; no runtime is
named in the detection code, `runs/runtimeModelFallback.ts`). Today
`claude-agent-acp` declares its `model_refusal_fallback` warning ("… declined this
request; retried with …", or "Model fallback") and `codex-acp` its
`model/rerouted` notice ("Model rerouted"). The controller reports it through
`on_model_fallback` only while this launch's prompt is in flight or just after
its final answer — never during a `session/resume` replay or for a child session
— and the Host adapter records the Run's first report on the Run
(`model_override_json.runtime_model_fallback`, `recordRuntimeModelFallback`).
The report counts from receipt, not from that row's commit: it is noted in the
receiving server process before anything is awaited and read from that note
first (`runModelFallback`) until the row commits (a failed write keeps the note
for the process), and its write runs on its own chain in `launchModelWrites`,
never behind the per-update display observations — a Gmail release holds the
Run row `FOR UPDATE` and a fact or flag `FOR SHARE`, so the row write can wait
behind the very step it must stop. Another server process sees it once the row
commits. A step that must stop on it registers a commit guard
(`stopAtCommitOnModelFallback` over `guardTransactionCommit`, `db/tx.ts`): a
synchronous check of the note immediately before its `COMMIT` is issued, so a
report received while the step waits on SQL after its check rolls it back; what
committed first stays (ADR 0034 §4). A missing model, an
echo, a `config_option_update`, an alias answered by its concrete id, a dated
id or a usage row naming another model is never a fallback. A consumer decides
what a report means: a Gmail application-update round stops on one (ADR 0034 §4);
an ordinary conversation only shows the notice (`runtime_notice`). The adapter
does not stop the CLI on a report.

## Source and verification

- Registry/specs: `server/src/modules/runtimeAdapters/specs.ts` and
  `runtimeDefinitions.ts`.
- Single adapter: `server/src/modules/runtimeAdapters/acpRuntimeAdapter.ts`.
- ACP controller: `server/src/modules/runs/cliConversationProtocol.ts`.
- Host dispatch: `server/src/modules/runs/remoteHostCliAdapter.ts` and
  `server/src/modules/hosts/`.
- Runtime provisioning: `server/src/modules/agents/repository.ts` and
  `server/src/modules/hosts/`.
- Bounded provider calls: `server/src/modules/providers/` and
  `server/src/modules/runtimeContext/invocationInventory.ts`.
- Runtime identity, backend modes and public contracts:
  `packages/protocol/src/agents.ts` and `server/src/db/schema/agents.ts`.

Tests should exercise the shared ACP controller and host dispatch, plus
registry admission and Profile backend validation. Do not restore a private
Agent loop or a Provider-backed Agent adapter to obtain a test-only no-login
path.

Skill delivery uses the original-package library only: `PgRuntimeSkillProvider`
delegates to `loadSelectedSkills`; acquisition and both Gateway authorization
passes preserve Run scope and revalidate bindings and exact bytes (locking on
the final pass). Hosts materialize accepted Delivery files with their original
hashes and source/planned-item references. There are no normalized Skill
renderers. The Work Skill remains a separate required code contract. When an authenticated
Web personal Assistant has the account-read action, both its Work Skill and
each launch's prompt pointer explain how to look up a Project by name or
description and read its overview, board, and discussions in the personal
conversation. The tools still enforce the person's current access and the
source Space's model-read setting.

Antigravity CLI reports uncached input and cached reads as separate ACP buckets.
The shared measurement parser preserves those counts with strict nonnegative
values and total consistency checks. An absent or
null optional prompt usage is unknown, not an execution failure. Successful
preauthorization notices remain in the audit trail but are omitted from ordinary
conversation parts; cancellations and errors remain visible.

Independent quota allowances carry `windows[].scope` (`account`, `model`, or
`family`). Claude's shared session/week rows remain account meters; its scoped
weekly rows and Antigravity's model-family buckets never become a maximum-based
account total. Antigravity exposes no overall meter, so its legacy summary
percentages remain unknown. Cursor's `cursor_own_models` and `cursor_other_models` sit
beside its billing-cycle total when the plan reports them. The server also corrects older cached Antigravity
summaries and prefers Claude's named shared meters. A refusal with independently
scoped allowances is not itself proof that the entire login is exhausted.

<a id="quota-model-switch"></a>
A [recovery switch](../architecture/RUNS_AND_OUTPUTS.md#quota-recovery) changes
only the interrupted Run's requested ACP model. Given a known current model,
the server selects the first distinct non-default option on the same native
CLI installation, excluding recognized aliases. A measured shared window at or above
reserve blocks selection. Where allowances are metered apart (Antigravity's Gemini and
third-party models, Cursor's own and other models), only a model of the other allowance
with room is offered. For a retained conversation, selection and admission
require a matching vendor session and known context usage at most 4,096 tokens
and at most a quarter of the window. A session the interrupted Run opened itself
is not retained: the switch gives it up and the retry starts fresh.

The choice preserves login, workspace, a retained native session and other options. It authorizes
no Host or funding change and guarantees neither the route nor vendor acceptance.
Another refusal still counts against the Supervisor's attempt budget.

Reuse / Dependency Check: reuses quota recovery, the Supervisor's attempt budget,
Host-advertised ACP model options and shared Run controls. This is Rainver-owned
admission/consent behavior, with no new retry engine, dependency or migration.

Explicit “exhausted capacity on this model” / “model quota exhausted” terminal
refusals share the quota recovery path across registered ACP runtimes, in
addition to spec-declared vendor wording. Generic 429/rate limits retain their
existing classification; Provider-bound executions do not enter native-login
quota recovery.

Conversation settings can save advance switch consent (off by default) with
the CLI options in the authorized settings transaction. This Rainver policy
lives in `sessions.metadata_json.quota_model_switch`, outside ACP. A match for
the conversation, Agent, user who saved it, runtime Profile and runtime key
lets recovery select an eligible alternative without another prompt.
Other users, Profiles and runtimes do not
inherit consent. Without an alternative, recovery retains its waiting controls.

Reuse / Dependency Check: extends the existing settings command, session metadata,
quota model selection and recovery scheduler; no new dependency, migration or
retry mechanism.


For remote ACP runs, the stdio controller consumes protocol stdout as it arrives. Only a
launch without that controller collects stdout as its fallback reply. The normalized host
event log remains the source of a remote turn's visible text and tool activity.
