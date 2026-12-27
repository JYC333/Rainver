# Module: Provider Policy

## Current Approach (Personal/Family Use)

The server encrypts API keys in user-owned `Credential` rows. A user-owned
`ModelProvider` has an optional primary credential (`model_providers.credential_id`
can be `NULL`). `has_api_key` and `has_subscription` report whether its type is
`api_key` or `subscription_oauth`, respectively. Without a primary credential,
both flags are `false`. Neither flag establishes call eligibility.

Opening the Provider editor initializes all fields from the latest saved configuration.
Cancelling discards the draft, including any replacement key. The network picker
keeps the saved binding visible as unavailable when its profile cannot be read.
Selecting Direct explicitly clears the binding. The Space runtime
default can be edited and saved once its read (including a retry) succeeds for the current
Space. A successful empty result selects the native backend.

Creating a Provider adds an enabled grant in `model_provider_space_grants`
for the active Space. Only the Provider owner can set a grant, and only
with active membership in the target Space. Either the `managed_subscription_oauth`
channel or a primary `subscription_oauth` credential restricts grants to the
Provider's home Space. The Provider owner or a target Space owner/admin can
revoke an enabled grant. Revocation disables the row and clears its default flag.

The current Space's grant stores `is_default` and `network_profile_id`.
A successful `provider.update` that explicitly supplies `network_profile_id`
(including `null`) or `is_default` (including `false`) creates an enabled grant
in that Space or sets the existing grant's `enabled` to `true`, even if the
grant was revoked. The grant conditions above still apply. The update's
`enabled` field controls only the Provider itself. Omitting both grant fields
skips the grant write. Omitting `network_profile_id` preserves any existing
binding. A grant naming no profile falls back to the Provider's own profile
only in the Space that profile belongs to (`providerNetworkBinding`,
`personalLaunchContextDb` "routes a Provider's sends in another Space").

`GET /api/v1/providers` and its `/:configId` detail route require a grant row
in the current Space even for the Provider owner. Only that owner can see
a disabled Provider, a disabled grant or a Provider with a primary
`subscription_oauth` credential.
The client's `providersApi.usable()` filters for `enabled && grant_enabled !== false`.
It guarantees neither [routing eligibility](../architecture/ROUTING.md#candidate-scope-and-authority)
nor permission to spend.

`GET /api/v1/providers/:configId/credentials` requires an authenticated active
Space member, an enabled Provider and an enabled grant there. It rejects the
`managed_subscription_oauth` channel. The read needs no ownership check and can
enroll an existing primary credential at position 0 in the Provider's home
Space without overwriting an existing pool entry. The response includes
rotation and fallback settings and API key member metadata (IDs, names,
positions, enabled state, health, cooldown and usage), never secrets.

Only the Provider owner can edit Provider metadata, replace API keys, add
or remove pool members or change pool settings. [Managed subscriptions](credentials.md#what-this-module-owns)
reject pool operations, API key replacement and Provider type changes.

Every Space member can read auxiliary task chains in `provider_task_policies`
via `GET /api/v1/providers/task-policies`. The personal Assistant reads the same
Space-attributed rows via `providers.task_policies`. Space owners and admins
edit these policies. `provider.task_policy.set` takes a nonempty chain of
Provider IDs with optional models. `putTaskPolicy` checks that each Provider and
its Space grant are enabled and validates task compatibility. Saving a chain
neither authorizes spend nor guarantees a successful call.

Retrieval embedding dimension is a normalized Space setting. Provider
adapters map it to request parameters
where supported and validate the returned vector length. Vectors are matched
to inputs by position, so a batched adapter (Cohere) also refuses a batch that
returns fewer vectors than it was sent rather than shifting every later vector
onto the neighbouring chunk.

Retrieval Settings offers Space-wide Provider/model choices for the four
`retrieval_*` tasks below and mirrors the server's vendor checks when the
registry is available. `retrieval_embedding` requires embedding support (OpenAI, OpenRouter,
OpenAI-compatible endpoints, Ollama, ZeroEntropy or Cohere).
`retrieval_rerank` requires native rerank (ZeroEntropy or Cohere).

For `retrieval_query_rewrite`, `retrieval_synthesis`, `prompt_revision`,
`room_conversation_title` and `voice_transcript_cleanup`, `providerSupportsTask`
requires `supportsChat && !subscriptionOnly`. This excludes `openai_codex`.
Both API-key Anthropic and managed Claude use `anthropic`, which passes that
vendor check. Of these tasks, only `voice_transcript_cleanup` also rejects
`credential_channel = managed_subscription_oauth` on chain write. The separate
[voice cleanup binding](../../server/src/modules/settings/voiceCleanupBinding.ts)
requires a listed model and an API key and Provider owned by the instance
admin in their personal Space.

Query rewrite prompt text lives outside the policy and is resolved
through the Prompt Library asset `retrieval.query_rewrite` before the chat
provider call.

The Providers page remains the single place to create and maintain provider
credentials, but it labels provider capabilities explicitly (`Chat`,
`Embeddings`, `Native rerank`) and has separate add flows for ordinary chat
providers, embedding providers, and rerank providers. ZeroEntropy and Cohere
are presented as separate embedding and rerank presets: `zembed-*` /
`embed-v4.0` models configure `retrieval_embedding` and embedding dimensions,
while `zerank-*` / `rerank-v4.0-pro` models configure native rerank task
policies. Embedding and rerank creation do not expose the chat provider
`API protocol` selector; the selected preset owns the backend adapter type.
Provider presets are server-owned under `server/src/modules/providers/presets/`
and exposed through `GET /api/v1/providers/presets`. Frontend code consumes
this catalog but does not hardcode vendor preset facts. A failed read offers a
local retry. Each retrieval add flow requires a matching preset, while custom
chat setup remains available when the vendor registry is loaded. `GET
/api/v1/providers/vendors` serves the vendor registry itself — identity,
protocol, capability flags, published endpoint, and whether a credential is
required — and is the single source the web client and `providerSupportsTask`
both read. None of those facts is restated in the client or in a per-task
table. Creating a provider
from a preset goes through `POST /api/v1/providers/from-preset`; for embedding
and rerank presets the server also configures the corresponding retrieval task
policy and retrieval settings.

`model_providers.base_url` is required and represents the Provider's managed API
endpoint for server-side model calls. Provider records may additionally carry CLI bridge endpoints in
`config_json`: `claude_compatible_base_url` for Anthropic-compatible Claude CLI
overrides and `openai_compatible_base_url` for OpenAI Responses-compatible Codex
CLI overrides.

In [Provider invocation](../../server/src/modules/providers/invocation/invocation.ts),
chat, messages and nonempty embedding and rerank requests call
`authorizeCredentialSpend` at entry with the requested Provider ID or `null`.
Messages, embedding and rerank can consult a task chain. Direct chat skips
that lookup, as do messages with `output_format` or `allow_provider_fallback: false`.

The task chain and Provider fallback share the entry spend decision.
[`getInvocationTarget`](../../server/src/modules/providers/commands/store.ts)
resolves each target's network settings and credentials in process. API key
candidates come from enabled pool members outside cooldown. When allowed,
`providerTargets` resolves the primary Provider's `fallback_provider_ids`
in order as needed, skipping targets it cannot resolve. A chat or messages
call uses at most one managed subscription per vendor, whether the task chain, a
fallback list or the caller's own Provider names it
(`oneSubscriptionPerVendor`). The account is fixed after its owner check and
before its sign-in is read, so one whose sign-in cannot be renewed, or whose
send egress policy then denies, still counts; a second account is refused
without its sign-in being read or renewed. Other Providers are still reached,
and with none left the first account's own failure is the answer. `single_attempt`
prevents retries and fallback. Metering failures and permanent invocation
failures can also stop the chain early.

Runtime adapters never read Provider keys from ambient environment variables.
A [CLI login](credentials.md#what-a-clis-login-is-instead) stays with the copy
on its execution host (ADR 0016). A Provider-bound CLI Run requires
`authorizeCredentialSpend` before the server issues an expiring proxy lease.
The upstream key never enters the CLI environment.

`model_providers.provider_type` records vendor identity (`openai`,
`openai_codex`, `anthropic`, `minimax`, `openrouter`, `deepseek`, `ollama`,
`cohere`, `zeroentropy`, or the explicitly unknown `openai_compatible`), not a
wire protocol. The server-owned
vendor registry resolves that identity to the chat protocol and the capability
profile, and to nothing about a chat implementation: which pi-ai catalog
describes a vendor's models is a fact about pi-ai and lives with the adapter.
Managed chat calls run through
`@earendil-works/pi-ai`; per-space `base_url`, NetworkProfile fetch routing,
Rainver credential pools, egress authorization, usage recording, and
structured-output validation remain outside pi-ai. MiniMax uses its
Anthropic-compatible endpoint. A requested model uses its pi-ai catalog entry
when one exists. Completion-budget
authority is ordered: an explicit caller `max_tokens` wins, then an
Rainver `modelSpecs` recommendation when one is independently registered;
otherwise the Pi Model's `maxTokens` governs (the pi-ai catalog value for a
catalogued model, or the adapter's 16,384 fallback for an uncatalogued model).
The catalog fallback is intentionally not copied into `modelSpecs`, whose
limits also drive Runtime Context planning and therefore require their own
vendor provenance. `openai_compatible_base_url` and
`claude_compatible_base_url` remain CLI bridge configuration and do not select
the managed chat protocol.

Managed Claude and OpenAI Codex subscriptions are owner-only, including for
direct managed work such as Project Research and Question Refinement. When
the primary credential is `subscription_oauth`, `getInvocationTarget` requires
`subjectUserId` (from `metering.subject_user_id` on these invocation paths)
to match the Provider owner before [OAuth resolution](credentials.md#oauth-refresh).
This check is independent of spend authorization.

Codex structured output is implemented as a single constrained tool over the
Responses transport and uses the protocol-native `tool_choice: "required"`;
ordinary OpenAI-compatible chat retains the Chat Completions function-choice
shape.

CLI subscription logins (a host's copy of Claude Code or Codex running on its
own login, not bound to a Provider) are rationed by a Space policy rather than
a spend cap: `subscription_quota { warn_pct: 70, reserve_pct: 85 }`
(`providers/subscriptionQuotaPolicy.ts`, `GET|PUT
/api/v1/providers/subscription-quota-policy`, owner/admin to change through
`provider.subscription_quota_policy.set`, shown on
the Providers page; the GET is shared with the personal Assistant as
`providers.subscription_quota_policy`, attributed to the Space). Past the reserve line Agent-triggered Room turns wait for
the window; a person's turns never do (`modules/rooms.md`, "Subscription quota
gate").

Source post-processing and Project Research synthesis are server-managed work,
not user Automations. Project Research stage executions are ordinary Agent
Runs pinned to the selected AgentRuntimeProfile; bounded provider operations
use ProviderTask policy and accounting rather than a managed API Agent runtime.
When their rule/setup was explicitly configured by the user, the trusted
internal run creator records that scope in the immutable run contract through
the typed managed-execution policy. The credential policy can then allow the
corresponding `job` or `system` Run without a second approval prompt, and the
failure policy keeps provider/CLI failures on the owning Source or Research
operation instead of converting them into a generic Supervisor review. This
does not grant the same exception to
`trigger_origin='automation'`; ordinary unattended Automations still require
their own pre-authorization.

The AgentRuntimeProfile owns runtime backend selection, and which runtimes may
be Provider-backed is a registry fact, not a Host fact. A Profile may choose
`backend_mode = "model_provider"` only when its runtime's
`AgentRuntimeDefinition` reports `supports_model_provider`, which comes from
the spec's `credentials.credential_mode`
(`runtimeAdapters/runtimeDefinitions.ts`). **Only OpenCode declares
`cli_profile_or_model_provider`.** Claude Code and Codex CLI declare
`cli_profile`: they run on the execution Host's own vendor login, and
`assertBackendModeBinding` refuses a `model_provider` Profile for them with
422. `server/test/runtimeAuthority.test.ts` pins the registry fact that refusal
reads — `supportsRuntimeBackendMode("claude_code", "model_provider")` is
`false` — not the route's status code. The frame builders for an Anthropic
or Codex provider binding are in `runs/remoteProviderBinding.ts`. No Profile
can select the mode that reaches them. Do not treat those builders as a live
path.

Provider creation saves the connection without typed model IDs. The provider edit card
requests the live model catalog and falls back to configured choices. Choosing Default
clears the explicit model override. Save connection changes before selecting from its catalog.
The Provider selector waits for the selected provider’s vendor identity before
requesting its model list. It requests a fresh chat catalog when MiniMax is selected,
using the same official regional origin and the authorized Provider credential.
It falls back to the configured catalog when discovery is unavailable. A new,
unset model takes the first returned option; saved model selections remain pinned.

MiniMax has two explicit chat presets in Model Services and the Agent dialog.
MiniMax (CN) retains the original preset ID and uses [api.minimax.cn](https://platform.minimax.cn/docs/api-reference/text-anthropic-api).
MiniMax (Global) uses [api.minimax.io](https://platform.minimax.io/docs/api-reference/text-anthropic-api).
Each preset uses the same regional origin for the main and Claude-compatible
roots (`/anthropic`) and the OpenAI-compatible root (`/v1`). Custom MiniMax
requires an explicit base URL. Switching presets clears the unsubmitted key.
Switching to Custom keeps the vendor and clears all three URLs.
The [official OpenCode guide](https://platform.minimax.cn/docs/m-plan/opencode)
also shows the versioned Anthropic base. On official MiniMax origins the
proxy includes the version exactly once when forwarding `/v1/messages`.
Discovery requests `/v1/models` on the selected origin. Existing URLs remain
unchanged. A legacy MiniMax row without a URL still resolves to
`https://api.minimaxi.com/anthropic`. To move an existing connection, its
owner updates the relevant roots together in the model service settings.

For an OpenCode `model_provider` Profile the Provider row remains the source of
truth, and its vendor protocol picks the endpoint: an `anthropic_messages`
vendor uses `config_json.claude_compatible_base_url` on an `anthropic`-route
lease, registered in OpenCode as `@ai-sdk/anthropic`; an `openai_completions`
vendor uses `config_json.openai_compatible_base_url` on an `openai`-route
lease as `@ai-sdk/openai-compatible` (`runs/adapterProviderRequirement.ts`).
An official MiniMax connection (vendor `minimax`, official regional Anthropic
URL, `MiniMax-M*` model) is declared as OpenCode's built-in `minimax` (global)
or `minimax-cn` (mainland) provider on the same lease; see
[runtime-adapters](runtime-adapters.md) for the selection rule.
`default_model` / `available_models` store model choices. The
server creates a short-lived per-run provider proxy lease and writes a
Run-scoped `opencode.json` into the Run's isolated runtime profile
(`OPENCODE_CONFIG`) containing the proxy address, the lease token and the
selected model — never the upstream key. A conversation bound to that service may
choose another model the service actually offers: its configured catalog, its
fixed binding, and, for MiniMax, the live official catalog. The choice is
checked when the conversation setting is saved and again when the run is launched.
A saved model of that service is kept when the list no longer contains it or the
live catalog cannot be read. The turn is refused and Conversation settings say
so, instead of billing another model. Someone who cannot use the Provider is
not shown its models and cannot save session options for it. Switching the
conversation onto another service they can use remains the explicit backend
switch. It does not change
the Agent profile's default model, another conversation, or a run that has
already started, and it does not switch the service. Claude Code and Codex stay
on their host login. The Profile must also name an
execution Host and installation; either Host kind qualifies, since the daemon
receives a lease address rather than a credential. Provider API keys are never
released into a runtime subprocess environment: the provider proxy resolves the
real key server-side and forwards requests to the configured compatible URL
using the selected provider grant's NetworkProfile. A client disconnect
cancels the upstream fetch, including while it is waiting for headers or body data.
Subscription CONNECT tunnels allow up to 15 seconds to resolve the upstream host and establish its
TCP connection. The deadline is cleared once the connection is established.
Provider Proxy shutdown closes remaining client connections, including active
HTTP requests and subscription tunnels.

NetworkProfiles are space-scoped reusable routing profiles; their list and
detail reads (owner/admin) are shared with the personal Assistant, whose model
never receives a profile's proxy URL or `NO_PROXY` list
(`networkProfiles/personReads.ts`), as are the vendor and preset catalogs
(`providers/personReads.ts`). They support
`direct` and `http_proxy` modes. HTTP proxy URLs are not credential carriers;
proxy URLs with embedded usernames or passwords are rejected. `NO_PROXY` values
are applied to both server-side provider fetches and CLI subprocess proxy env.
The formal profile delete (`networkProfileRepositoryIn(...).delete`) takes the
Providers and then the grants that name the profile (`FOR NO KEY UPDATE`, by
id) before the row its foreign keys null, the Provider → grant → profile order
a send admission locks them in, so the two never deadlock: a delete arriving
during an open admission waits for its commit, and the next admission refuses.
A reference attached concurrently is serialized with the delete by one
transaction-scoped key per profile, in one order — Provider, then the key,
then grants. The delete takes the Providers naming the profile, then the key
exclusively, then the grants (a Provider that came to name it between its
Provider scan and the key is refused as a 409 conflict, to be retried, rather
than locked out of order). The formal writers that name a profile on a grant
(`grantProviderToSpace`, the create's grant) hold it shared in their write
transaction and read the profile again (`lockNetworkProfileAttach`; gone: a
validation error); `provider.update` and `provider.grant.set` admission
(`operation.authorize`) holds the Provider row — `FOR NO KEY UPDATE`, the
strength the writer's own `UPDATE` needs, as do `provider.delete`,
`provider.credential.add`/`remove` and `provider.pool_config.update` — and then, before any grant
write (including the default switch's `clearDefault`), the keys of the
requested profile and of the profiles the Provider and its target grant name
now (`holdNetworkProfileReferences`, by id). An attach either commits before
the grant scan, which then locks it in order, or waits and is refused; sends
never take the key. A locked Run-destination read (`loadRunProvider` with
`lock`) takes the Provider and then its grant by separate statements, as the
send gate does, never a join's `FOR SHARE OF` in the plan's row-mark order
(`projectResearchCritiqueSendAdmissionDb`: two transactions at the operation
entry — keeping, switching and default-switching a profile beside its delete,
and the formal Provider delete beside the locked read). A caller judging several
Providers' routes in one transaction — the personal Assistant's model-channel
release (the receiving launch's Provider and every upstream reading Run's, in
every Space the read drew on: the account read, lexical search, a continuation's
bind or resume, the history tools) — never holds them Provider by Provider: inside
`withProviderRouteHold` (`providers/routeHold.ts`) the locked route reads
(`loadRunProvider`, `providerNetworkBinding` with `lock`, `holdProviderRoutes`)
record the row versions they judge and take no lock, and the judgement ends with
one phased hold — every Provider row, then every grant, then every network profile,
`FOR SHARE`, each phase in id order across Spaces — the delete's own order, so a
release waiting for one Provider's row holds no grant or profile a delete waits
for. A version changed since it was judged refuses the commit (409,
`ProviderRouteChangedError`; under REPEATABLE READ the hold fails with 40001 first).
A launch's bind (`bindAttemptLaunchAfterResumeCheck`) does not fail its Run on it:
the bind rolls back — nothing bound or recorded, no frame sent — and judges again
from the start in a new transaction, at most `BIND_JUDGEMENTS` (3) times, answering
that judgement as any first one (resumed, stale `model_sources_changed` with its
retirement, stopped, or a newer session refused); a stop asked between two judgements
is answered as a stop. A route still changing in every judgement judged nothing stale:
it is refused as the retryable `model_route_unsettled` (`MODEL_ROUTE_UNSETTLED`, not a
resume refusal and not retried by the Supervisor), keeping the vendor session, its
retained Sources and the thread untouched with no frame sent, so the next turn resumes
it (`personalLaunchContextDb` "judges a bind whose Provider route changed while judged
again", "refuses a bind whose Provider route changes in every judgement as retryable",
"answers a stop asked between two judgements"). The Web personal Assistant's
conversation read (`GET /api/v1/me/assistant`) publishes that refusal to its owner
as `latest_run.failure_code: "model_route_unsettled"` — the only public failure
code (`PERSONAL_ASSISTANT_PUBLIC_FAILURE_CODES`), taken from the failed turn's
`chat_completed`, never its error text, Provider, route or grant — and the panel
says nothing was sent and the conversation is kept, so the person sends the message
again; a new send is a new `request_id` in the same Session (`roomsDb` "tells the
person a turn whose Provider route never settled may be resent"). A send whose POST
queued the turn but whose receipt the browser lost is asked after on the next read
(`?request_id=`, the id the browser minted): the read answers `request: { request_id,
failed }` only for a turn that request queued in this conversation, and nothing else of
it. Confirmed failed, the browser drops the id, so resending the same message is a new
turn instead of replaying the failed one; a receipt still unknown (no `request`) or
another turn's failure keeps it, so a retry stays idempotent (Chromium
`personal-assistant.browser.mjs`). The final grants and the network
profiles they name stay held to the commit (`personalRunModelDeepReadDb` "holds the
receiving launch's Provider and every upstream reading Run's Provider in one phased
order": the formal account read beside the formal profile delete, two Spaces). Every
formal Provider writer holds at most one Provider row before its keys and grants, so
none crosses that order.
Every default switch of one Space — `provider.create`, `provider.update` and
`provider.grant.set` making a Provider the default — first takes one
transaction-scoped key for that Space (`model-provider-default:<space>`, in
`clearDefault`, each path's first grant write), then clears only the grants
still marked default: switches run one after another and leave one default,
where with row locks alone a waiting switch would skip the old default once
cleared and miss the one just committed. The key comes after the Provider and
profile keys admission takes and before any grant row; the Provider delete
takes no key (its Provider row, then that Provider's grants), so the orders do
not cross (`projectResearchCritiqueSendAdmissionDb` "default switches of one
Space", three writers on separate connections). Two writers of the same Provider
queue on its row at admission: with only a share there, an `update` holding the
Space key while it waits to write the Provider row and a `grant.set` holding the
share while it waits for that key would deadlock (`projectResearchCritiqueSendAdmissionDb`
"provider.update and provider.grant.set making the same Provider the default").
For server-side fetches, a port-qualified entry matches only that port, including
the URL scheme’s default port when the target omits it. Server-side proxied
requests share a bounded pool of dispatchers keyed by proxy URL. Evicted
dispatchers close after their in-flight requests finish.

Provider calls emit best-effort observations to the append-only `usage` module.
Managed API invocations record pi-ai's per-call token detail once at the
Rainver provider boundary; provider-proxy responses use their existing
path. Both normalize into mutually exclusive token buckets. Prompts,
completions, request/response bodies, credentials, and raw CLI transcripts are
excluded. See `docs/TOKEN_USAGE_METERING.md`.

## Agent Runtime Profile model binding

`AgentVersion` contains no provider/model deployment binding. An
`AgentRuntimeProfile` may select a ModelProvider granted to the Space and explicit model
when the runtime supports that protocol (`backend_mode = model_provider`) and
the Profile names an execution Host and installation — the built-in Server
Runtime or a paired Host. Native mode instead uses the runtime's login on the
selected Host. See [Run snapshots and pinned Conversation bindings](../architecture/AGENT_RUNTIME_AUTHORITY.md#run-authority-and-snapshots)
for the effects of Profile edits and subsequent routing.

The optional Space provisioning template is a separate choice for future
default Profiles; it never changes existing Profiles or supplies a dispatch
fallback.

### One model source control

`ProviderSelector` (`apps/web/src/modules/providers/`) is the only control that
picks a service and its model: the Agent's Runtime environment, the Space
default (`SpaceModelSourceCard`, Model Services page), New Agent and Retrieval
Settings use it. It reads and adds services in the Space on screen unless given
another `spaceId`: New Agent passes the Space the Agent will be placed in, and
the add dialog then names it. Where a Host's own account is allowed it is one more source in the
same list, worded by `nativeSource.ts` from what the Host reports. An OpenCode
2.x copy, whose accounts cannot reach an isolated session, is offered as the
models it lists without signing in, and a model service is recommended first.
Choosing another service clears the previous model. A person who may add a
service does so in a dialog over the form, which keeps its draft; anyone else
is told whom to ask. The control says whose service it is and that calls go to
its API key. It never claims that a vendor plan (OpenCode Go included) covers
them: nothing Rainver reads confirms that. Either choice affects new
conversations or new Agents only; an existing conversation moves only by its
own explicit switch.

An OpenCode conversation that is already on a model service keeps that
service's models in its model control. The free models shown beside them are
only the models that copy lists in its blank isolated probe and that the same
copy's own model list prices at zero ([hosts](hosts.md), `native_free_models`).
pi-ai's catalog is not consulted for OpenCode's own models; it still serves
Rainver's API calls, OAuth and costs. A Host that does not report those prices
(an older daemon or a failed read) offers no free model, and the menu says so.
Each group heading shows how many models it holds, and the menu scrolls to the
last one. Choosing one asks the person to confirm. The next
message of that one Agent in that conversation then uses the CLI's own path:
the service key and the previous CLI session are not reused, and the Agent's
default profile stays. Switching back sends the service id that was shown.
If the profile's service changed, including to another service with the same
model name, that confirmation is refused until the person refreshes, and
permission is checked again for the service they confirm. A conversation
already on a service is not moved to a different service by a same-source
model change. After the free switch, an ordinary save keeps the explicit free
model unless the person chooses another free model this copy still offers.
Sending uses that model only while the host still offers it; otherwise the
turn does not start until the person chooses another free model or switches
back. An Agent cannot make this
switch. A conversation that started on the CLI account is not limited to the
free list.

## What We Have NOT Built

- A separate Space-owned enterprise BYO-key authority beyond the current
  user-owned providers and explicit Space grants
- A general rule-based provider routing table beyond Space defaults,
  provider-task policies, and provider fallback chains
- Provider health dashboard
- Dedicated on-prem fleet administration beyond configurable provider base URLs

These are not implemented. The current provider store and usage
ledger cover the implemented personal/family operational model: keys are
encrypted, user-owned, Space-granted, policy-gated, and never injected as broad
process environment.


## Provider Risks to Document

| Provider | Risk |
|---|---|
| Anthropic (Claude) | Data sent to Anthropic servers; not for private/sensitive enterprise data without a data processing agreement |
| OpenAI (Codex) | Same; OpenAI API terms apply |
| Any cloud LLM | Accepted Runtime Context Delivery may include Memory and Project data. Review egress policy and sensitivity ceilings before using a third-party provider |
| Trusted local deployment | No external data transmission when the declaration holds; see "Local deployments" below |

## Local deployments

Whether a Provider call is a *local* egress (allowed while a Space's
`external_egress_enabled` is off, and for Sources whose class is
`local_provider_allowed`) is decided by `providerEgressDestination`
(`retrieval/egress/egressPolicy.ts`) from three facts that must all hold:

1. The Provider is declared `deployment: "trusted_local"` (stored in
   `model_providers.config_json`, exposed as `deployment` on the DTO). Only a
   self-hostable vendor (`VendorDescriptor.selfHostable`: `ollama`,
   `openai_compatible`) may carry the declaration, and only a Space owner or
   admin may make it (`ProviderCommandStore.requireSpaceOwnerOrAdmin`); the
   Provider owner alone cannot. The same vouch is required again whenever a
   declared Provider is pointed at another endpoint (`base_url` or either
   compatible bridge URL), changes vendor, or is re-declared. The declaration
   counts only in the Provider's home Space (`model_providers.space_id`),
   where it was vouched: granted into another Space, nobody there vouched for
   it, so there it is external.
2. The endpoint the call will reach is inside this instance's network
   (`isInstanceNetworkUrl`): `localhost`/loopback, a private, link-local or
   otherwise non-public address, a single-label name such as a Compose
   service, or a `.local`/`.lan`/`.internal`/`.home.arpa` style suffix. A
   public address or public-looking name is external however it is declared.
   For a CLI runtime bound to the Provider, the endpoint judged is the
   compatible bridge URL the runtime will actually use.
3. The fetch reaches that endpoint directly: no network profile proxy carries
   it. The route is the transport's own decision (`networkProfileRoute`,
   `networkProfiles/transport.ts`, the one `fetchWithNetworkProfile` sends by,
   `NO_PROXY` included); a proxied route is judged external
   (`providerRouteDestination`), since the proxy resolves the target and
   connects from its own network. Every gate that classifies a Provider send —
   the invocation's egress check and send fence, the critique attempt and send
   admission, the Daily Report, Reading revision and Note draft gates
   (`providerNetworkRoute`, the grant's profile before the Provider's), and a
   CLI runtime's proxy lease (`providerNetworkBinding`, its id and digest kept
   on a local lease, compared again by the personal Assistant's release, its
   lexical search and the provider proxy on every request) — reads that route;
   a send target whose route no longer matches its profile is refused. The
   judgements made before any lease exists — a Run's admission
   (`executionControlSnapshots`), its context preparation
   (`revalidateExecutionDestination`), the Delivery's egress authority and
   `runDestination` — hold a destination judged local to the same route
   (`routedRuntimeProviderDestination` / `classifyRoutedRunDestination`,
   `runtimeContext/runDestination.ts`, on the endpoint
   `runtimeProviderEndpoint` classifies), and a Run admitted local only (its
   control snapshot allows no external egress to the Provider) is refused a
   lease that would be external (`model_provider_route_not_local`) rather than
   minted one. The Delivery a launch actually carries binds it too: its gate
   records the destination it admitted (`invocation_deliveries.delivery_metadata_json`
   `egress_destination`, `PgInvocationDeliveryAuthorizer`), and the lease for
   that launch (`buildRemoteProviderBinding` with the Delivery's id,
   `preparedDeliveryDestination`) is refused as `model_provider_route_not_local`
   unless that Delivery was admitted to an external Provider — so an external
   admission, a local Delivery and then an external lease never pass by the
   earliest snapshot alone (`informationBriefingDestinationDb`). The provider
   proxy admits each send after the request body and its pre-send checks (model,
   pinned model, attribution) and immediately before the upstream fetch: the lease
   itself still live (`ProviderProxyLeaseRegistry.isLive`: not revoked by id, Run or
   Host, not expired — else 401 `provider_proxy_token_invalid`), checked before the
   admission and again with no await before the fetch. The managed CLI lease
   names the launch nonce that dispatch binds before handing the frame to
   the Host. Its short admission transaction (`resolveProviderApiKey` with a
   `ProviderSendAdmission`) takes the shared `runtime-egress-settings` advisory
   lock for the Run's Space, then holds the Run `FOR SHARE` and requires
   `running`. Claim, cancellation, requeue and settlement update that Run
   before changing its attempts. If the lease depends on an Automation
   credential grant, the transaction next holds a qualifying grant row
   `FOR SHARE` through the canonical link from the verified root Run, including
   for delegated and continuation Runs. The formal Automation archive and fire
   paths hold the exclusive settings lock before their Automation and grant
   rows. This send check only locks the grant row. A missing or revoked grant
   returns 403 `provider_proxy_automation_grant_missing` before key resolution,
   even if the bound launch and lease are still live. A request already admitted
   can finish. Then the transaction takes Provider → Provider Space grant
   → network profile in the established order. The Provider row and its grant are held
   `FOR SHARE`, still enabled and still resolving to the target the lease was minted on
   (`leaseSendBindingHolds` on the lease's `send_binding`: the same vendor type and
   route, deployment, compatible endpoint and model — resolved by `providerLeaseModel`,
   the mint's own resolution: the binding's, else the default, else the first non-blank
   listed model trimmed; otherwise 403 `provider_proxy_binding_changed`, and a lease
   minted without a binding sends nothing); then the network profile the grant (else
   the Provider, only while that profile belongs to the lease's Space: NetworkProfiles are
   Space-scoped, so a grant to another Space naming none — the formal grant's default —
   goes direct there, as every other send path resolves it, never through the home
   Space's proxy) names, held `FOR SHARE` (`providerNetworkBinding` with `lock`), and the
   transport chosen from it (`leaseSendTransport`): a lease judged local only while that
   profile is the one it was minted on, with the same digest, reaching the upstream
   directly — then over `directFetch`, never turned into a proxied send; otherwise 403
   `provider_proxy_route_changed` — and any other lease on the route that profile gives
   now (a profile named but unreadable refuses). Once the route is known, the
   managed CLI admission reads the latest committed attempt in the Run's Space.
   It must be running, have no cancellation request, and still name the lease's
   launch. The attempt read takes no row lock, since a resume bind may already
   hold Provider routes before writing that attempt. This read orders the
   admission with launch replacement or release, while the Run lock orders it
   with cancellation and settlement. Refusal is 403
   `provider_proxy_launch_inactive` even if the lease is still live.
   The admission also checks the Space's current `external_egress_enabled`
   before selecting the credential. Turning it off through Space Retrieval
   Settings takes the exclusive side of the same advisory lock. An external
   lease then gets 403 `provider_proxy_external_egress_disabled`. A local
   lease can send while its bound route still holds and reaches the endpoint
   directly. An external lease remains external if a profile edit makes its
   route direct, since the lease did not establish the local model and redirect
   guarantees. The request leaves on the chosen transport alone after the
   commit, so an edit that moves the endpoint, reroutes the grant or profile, or
   replaces the key is either seen by the admission or waits for it, and never sends
   the new key to the old endpoint or the old route. A withdrawn grant or Provider
   answers 404 `provider_proxy_credential_unavailable`, a pool without an active key
   400. It holds no transaction while it waits for the body or the network; a send
   admitted before a revocation committed stands (`personalLaunchContextDb` "admits
   each Proxy send after its body": a slow body with a revoke, an expiry and a formal
   endpoint and key update; "chooses each Proxy send's route in the admission
   transaction": an uncommitted profile or grant change the admission waits on, for a
   local and an external lease; "cuts off new Proxy sends at durable
   cancellation": a pending cancel, a terminal Run, an unbound or replaced
   launch, and an admitted request that finishes).
   `informationBriefingDestinationDb` covers a launched Delivery, the settings
   change racing a new request, a local direct route, and a request already
   admitted that finishes. Leases without a launch
   binding keep their existing admission. Subscription CONNECT uses its own
   lease registry. A send judged direct names an explicit direct dispatcher
   (`directFetch`: `fetchWithNetworkProfile`'s direct route, a local proxy
   lease, the default provider transport), never the process's global
   dispatcher, which an environment proxy (`NODE_USE_ENV_PROXY`,
   `HTTP_PROXY`) may replace.

   Space external egress is also judged at the Run/Delivery boundary and constrains
   what destination a lease can be minted for. At mint, `authorizeCredentialSpend`
   identifies which leases depend on the live Automation grant. For a bound
   launch, the proxy uses the resulting root Run ID to look up the current
   grant on every send. A separate managed setup authorization, such as a
   confirmed Gmail digest, retains its own policy.

   The personal Assistant's retained context has a separate release boundary.
   [ADR 0013 decision 15](../decisions/0013-personal-team-content-boundary.md#cross-space-reading)
   places the recheck at queueing and resume bind. Live account and history
   reads check what they release to the launch. If a source Space turns off
   model egress or the person loses a source grant after bind, that change
   governs later releases and resumes. A later request from the same bound
   launch can still pass proxy admission with context already released to
   it, as long as its own send checks pass. The external egress switch at
   this admission belongs to the Run's Space.

   Resume bind takes the personal Assistant's per-person lock, then the host
   thread and Session, before checking the retained source Spaces in Space-ID
   order and writing the attempt. Account delivery also takes the per-person
   lock, fences all consulted Spaces before its read snapshot, and locks the
   Session before the Run. Proxy admission takes the Run's Space
   settings lock and the Run first. Reusing the locked resume check there
   would invert that order. A per-send retained-context policy would need a
   launch-specific dependency check and a lock order shared with those
   release paths, including all contributing Spaces.
4. The model the call will run is not one the vendor serves from the cloud:
   Ollama's `-cloud`/`:cloud` models are forwarded by a local daemon to the
   vendor's hosted service and are external.

The vendor name proves nothing (the same Ollama daemon serves hosted models),
and a loopback URL proves nothing (a local gateway may forward anywhere), so
an undeclared Provider is external. A Run's model override or a runtime's own
configuration cannot change the classification: the declaration and the
endpoint are the Provider's, and a cloud model chosen at run time is judged as
such. Every judgement uses the model the call will actually run: for a Run,
`effectiveRunProviderModel` (`runs/remoteProviderBinding.ts`) — the model a
work-document Agent Run was queued on ([project-work-docs](project-work-docs.md)),
else the frozen Runtime Profile's model, then the Run's override, then the Provider default,
then its first listed model, the order the binding uses — never the default
alone. A proxy lease issued for a destination judged local carries that model
(`pinned_model`), and the provider proxy refuses a request naming any other
model, or a body-carrying request naming none (`403
provider_proxy_model_not_leased`). An automatic Gmail application-update Run's lease is
built only for the model its contract confirmed (`gmail_digest.pinned_model`, ADR 0034) and pinned
to it the same way; any other resolved model, or none, mints no lease. The model-only lease of a network-isolated
Run is stricter still: one named model, inference endpoints and an allowlisted
request structure only — every model-input node, tool outputs included, carries
inline content only, and Responses must send `store: false` (ADR 0030 §4a, `providers/proxy/modelOnlyPolicy.ts`,
`403 provider_proxy_request_not_leased` with a reason).

## When Adding a New Provider

1. Add provider metadata and validation in `server/src/modules/providers/`.
2. Store API keys through the encrypted user-owned `Credential` + `ModelProvider`
   command store path; do not add ambient provider-key env vars.
3. Choose the active grant's `network_profile_id` when the provider needs proxy
   routing; use direct routing for local or internal providers.
4. Create or configure the runtime adapter to reach the provider through the
   provider resolver, or — for a CLI runtime — through the proxy lease its
   daemon binding receives.
5. Document the provider in this file's risk table.
6. Note any license or terms-of-service constraint in `runtime-adapters.md`.

New managed API providers must be covered by provider-command-store tests and
runtime credential policy tests before they are considered wired.

## Related Files
- `server/src/config.ts` — provider/runtime config inputs
- `server/src/modules/projectFolders/` — sandbox/Project Folder boundaries
- `server/src/modules/runs/` and `runtimeAdapters/` — runtime adapter implementations
- `.agent/modules/runtime-adapters.md` — adapter registry and license notes


## Prompt method revision

Reading description generation and controlled method comparisons are bounded
ProviderTask Runs (`prompt_revision` / `prompt_method_comparison`), not personal
research Agents. The default is the enabled task-policy primary or granted Space
chat default; explicit advanced overrides retain credential eligibility and live
grant checks. Calls pin one concrete Provider/model with no cross-provider fallback.
`boundedProviderTaskRun.authorizeAttempt` permits a domain guard in the canonical
Delivery transaction; Reading uses it to fence Source/full-audience authority and
actual destination. The optional shared abort deadline propagates through the
existing Pi provider fetch/stream path. See [Reading methods](../architecture/READING_METHODS.md)
for private origins, two-target versions, quotas and cancellation limits.

## API subscription plan quota

The Usage page's subscription tab includes owner-only API plan quota, separate
from the historical Token/cost ledger and CLI account pools. `GET
/api/v1/providers/plan-usage` lists supported enabled API-key Providers owned by
the viewer with an enabled grant and active membership in the current Space;
it never contacts a vendor. `POST /api/v1/providers/:configId/plan-usage` is
`provider.plan_usage.refresh`, a system command (`SYSTEM_ACTIONS.md` "System
settings and tool configuration commands"): it answers a receipt, the worker
makes one read-only quota request using that Provider's primary credential
after commit, and the snapshot is released only by the issuer's status read
`GET /api/v1/system/commands/:commandId`.
Sharing permission to invoke a Provider does not share its account quota.
API plan cards reuse the CLI quota bar and local clock. Collector labels
`5h` and `7d` (including model-prefixed variants) support an elapsed-time
tick when the reset is in range. Other durations show only the known reset
and countdown. A clock tick never issues a provider request.

`providers/planUsage/` owns endpoint selection, vendor parsing and the read
service. It reuses the encrypted Credential resolver and active grant's
NetworkProfile; there is no new credential store, scheduler, quota cache table,
model call, pool rotation or pool health update. The settled snapshot lives
only in the command's own intent row (`system_command_intents`, the settings
block's durable command owner) for the issuer's status read. The quota page automatically queries every listed API Provider on entry and with
its shared "Refresh all quotas" action. At most three API requests run at once
within the section, each card updating as its own answer arrives, and one
account's failure does not stop the remaining accounts; a card stops showing
refresh activity once its own answer settles. A second refresh by the
same person for the same Provider and Space while one is active is refused
(409 `operation_conflict`, `error.metadata` `{code: "system_command_busy",
command_id}` — the id only for the same person and Space) instead of a second
vendor request. The browser's plan read (`providersApi.refreshPlanUsage`,
`systemCommandJoiningOwnActive` in `api/jobReads.ts`) then waits once on that
command's issuer-only status read in the Space it submitted to — which
rechecks the command's authority — so the Usage page and a conversation (or two
tabs) both get the one reading; it never resubmits, and a busy refusal without
an id, a failed joined command or any other refusal surfaces as it is. No other
command joins. The one exception is a caller that names the connection
revision it knows (the conversation's `readPlanUsage`): when the joined command
ended for an earlier revision — refused `plan_source_changed`, or answered
with another `source_revision` — it submits its own read once, after that
command is terminal, in the same session and Space; that submission may join a
newer active command but is never followed by another, and its own accepted
command is never resubmitted. Inside one worker, concurrent queries share one
request only at the same connection revision (`planSourceRevision`, including
the grant's revision: a grant revoked and restored during a query is another
key). After the vendor answers, the server re-reads the caller's grant and
refuses (409, command error code `plan_source_changed`) unless that same
revision still holds — the Provider, key row or revision, base URL, grant
(revoked, even if restored meanwhile) or effective NetworkProfile moved: a
different profile id (a Space grant's profile changes without moving the
Provider's revision) or the same profile edited or disabled in place (its
`updated_at`, which every profile edit moves). The worker's settle step then rechecks the
person's live actor and Provider authority before recording the snapshot, and
every status read resolves the reader's own session: a session signed out
during the vendor wait gets the 401 a new request would, and an account
disabled meanwhile leaves the command `needs_attention` with no snapshot kept. Existing
same-page readings remain visible with their measured time while refreshing;
returning to the page always queries again. No browser persistent quota cache or
background interval is used. Results remain only in the current page. A failed query clears that account's
reading; the UI distinguishes not queried, failure, measured zero and exhaustion.
Provider/key revisions and access are rechecked after the network request.
No account identity is inferred from the Rainver user or API key, so distinct
Provider connections remain separate rather than claiming a shared account.
Additional pool credentials are not queried by this first API-plan integration.

**CLI quota sources.** A CLI copy without a trusted Host reader (MiniMax Code,
OpenCode) or with one (Claude Code) can be explicitly linked by the person who
manages it to one of their own MiniMax plan connections listed above
(`API_PLAN_USAGE_LINK_VENDORS`), so one Token Plan reading serves every CLI that
bills to it. The link is that person's statement only: it does not identify the
CLI's own login (MiniMax Code's managed OAuth login has no documented quota
interface, and a regular pay-as-you-go `sk-api` key has no plan quota), and it
never changes dispatch, native login, Host quota probes, Room admission or what
other Room members see. `providers/planUsage/links.ts` keeps the choice per
person and Space in the existing `space_user` scoped settings row
(`usage.cli_plan_links`, keyed by Host + runtime + installation, with the
copy's generation and managed continuity marker when linked). No key copy or Host/CLI/browser credential
channel is added, and the links never reach the Host.
`provider.plan_usage.link.set` / `.link.delete`
(`PUT`/`DELETE /api/v1/providers/plan-usage/links/:hostId/:runtimeKey/:installation`)
are core operations under `provider.manage`, rechecked at admission, every
same-key replay and result release: the Host must pass the Host quota read gate
(`hosts/managedCliCopies.ts`: remote Host owner, or instance admin for the
built-in Host; never revoked), and a link also needs the copy currently reported
by that Host and the connection to be the person's own usable linkable plan
connection in this Space (else the hidden 404; another vendor's plan is 422).
`GET /api/v1/providers/plan-usage` adds `cli_copies`: every managed copy with
`linked` (a listed connection), `unlinked`, or `unavailable` (the chosen
connection was deleted, disabled, its grant revoked or moved to another vendor;
its id is withheld). Copies no longer reported by their Host, or on a Host the
person no longer manages (revoked, which is final), are not listed. The Host's heartbeat writer rotates
a copy's generation in `host_cli_copy_generations` under the Host row lock when
a complete report brings back a copy the previous complete report lacked.
A cold hello before discovery preserves the last probed ids. A Host looks only
for the runtimes the server names, so the server loads the enabled registry
agents before it listens ([Hosts](hosts.md)): a restart never makes a complete
report omit a copy that is still installed. Repeated reports,
liveness, offline and reports without capabilities leave them alone.

An own copy requires the exact generation. For a managed package, both Usage
and conversation quota resolve the original choice against the current
installation. A version change requires one unambiguous successor on that Host
and runtime and an unbroken chain of successful managed package upgrade or
rollback commands since linking. Each frozen prior version must lead to the
actual installation in the command result. This also recovers surviving
pre-upgrade settings on read, without rewriting settings. Removal, fresh
installation, uncertain command outcomes, an observed gap in managed inventory
or a reported change of login state or account set invalidate continuity. A
login state that could not be read (`logged_in: null`) is no change: the last
known state stays the baseline.
A person can explicitly replace or clear the original choice on the successor.
An unrelated write preserves the origin while an upgrade report awaits its
command receipt. The Host never receives a billing source.

Only linkable copy ids take
part (what the link write accepts: runtime and installation trimmed, 1–64
characters), once per runtime + installation, in the before/after snapshots,
the list and the locked read alike; other ids in a report (duplicate, empty,
padded, over-long) stay in the Host's stored capabilities for every other use
but are never listed, linked or given a generation, so they cannot fail the
heartbeat. Host ownership never changes
(a re-pair is a new Host id). A change outside Rainver that leaves
neither a command record nor a detectable inventory or account change cannot
be distinguished from an unchanged copy. A deleted link cannot be recovered.
Links are never inferred and an unlinked copy shows no quota (never zero).
The Usage page edits links in the API section's "CLI quota sources" card (with
a Providers setup hint when no MiniMax plan connection exists), lists the linked
copies on the plan's card, and in the CLI section shows a linked copy's source
with an anchor to that card instead of the "No CLI quota reader" badge. The plan
is queried once per connection on entry, refresh and per-card refresh; a link
change re-reads the list only, with no vendor or Host request. One link write
runs at a time; while it does, the panel reports busy (Refresh all, reload and
card refresh wait) and only the newest list read is adopted, so the read made
after the write wins over one sent before it. A Space switch clears the
previous Space's connections, copies and write status at once and drops late
answers and post-write reads for it. Key rotation
keeps the link to the connection, and the existing revision recheck after the
vendor wait still refuses a reading taken with the old key.

**Conversation plan sources.** The Room conversation quota read
(`GET …/conversations/:sessionId/quota`, `conversationQuota`) adds
`plan_sources`, resolved for the viewer alone by
`providers/planUsage/conversationSources.ts` with no vendor or Host request and
nothing written. Each Agent's backend is its newest Run in the conversation:
the Provider recorded at dispatch (`runs.model_provider_id`,
`recordRemoteRunBackend`), else the one its turn was created for
(`conversation_backend.model_provider_id`, the quota gate's own
`provider_bound` test), else the native copy of its Host thread — the same on
the built-in and a paired Host; an Agent with no Run yet uses its participating
conversation binding (`session_conversation_backends`, `model_provider` mode).
A Provider-bound Agent yields a source only when that Provider is one of the
viewer's own usable connections of a linkable vendor in this Space (the list
above); someone else's connection, another vendor, or a disabled, deleted,
out-of-grant or moved connection yields nothing, never a substitute plan. A
native Agent yields a source only through the viewer's own link on its
copy (including verified managed version continuity, above) — the copy its newest Run
used or, before its first Run here, the one its accounts entry names: `available` when linked,
`unavailable` (id withheld) when the linked connection is gone, and for an
unlinked MiniMax Code copy the viewer manages an `unlinked` hint pointing to
the Usage page. Sources are grouped by connection across Agents with their
`agent_ids` and `via` (`model_provider`, `cli_link`), and an available source
carries `revision`: an opaque digest of the connection's endpoint, key row id
and revision, Provider, grant and effective NetworkProfile revisions
(`planSourceRevision`, `planUsage/service.ts`) — never of a key, its
fingerprint or its reference — which changes when the key is replaced, the
grant is revoked and restored or the profile is edited. A reading carries the
same `source_revision` it was taken with. Both fields are optional for older
servers and clients. Nothing is stored: the
derivation never links a copy and is recomputed on every read, so another
member, Space or later backend change sees its own answer. The display never
feeds dispatch, login, Host quota probes or Room admission.

The composer's Usage control (`ConversationUsage.tsx`) reads each available
connection once when the conversation opens, through the same
`provider.plan_usage.refresh` command in the conversation's Space
(`readPlanUsage`, `conversationPlanUsage.ts`), and shows its 5-hour/weekly
used percentage and reset; the ring uses the highest current window. A plan is
an account of its own: one card per connection, naming every Agent that spends
it, whether through a linked CLI or a model service. A CLI linked to it with no
quota reader of its own (`agent_accounts[].can_refresh` false) and nothing to
choose or solve (one account, no problem) has no card beside it: its Agents are
named with the CLI, and its long-conversation settings move to the plan's card.
Otherwise the CLI keeps its card and names the plan there. A missing or lost
link is said on the CLI's own card. Concurrent requests share one; a reading up
to five minutes old is reused on re-entry and "Refresh plan" reuses one under
15 seconds old, so the five-minute quota re-read, reopening or repeated clicks
do not reach the vendor again (the server's busy refusal still guards other
tabs). The readings live only in this tab's memory keyed by viewer, Space,
connection, source revision and session epoch, are cleared at logout, and a
late answer after a switch of conversation, Space or person is dropped. A
reading is shown only for the revision it was taken with: a new key or a
restored grant hides the old reading at once and reads the new revision once;
a late answer of an older revision never replaces it, and an answer taken with
a newer revision than the view knows re-reads the conversation quota (no
vendor call) and is reused by the new slot. A source that leaves and returns is
read again (a young reading of the same revision is reused). Another tab's or
the Usage page's active read is joined (above), not shown as a failure; when
the key changed or the grant was revoked and restored while that read ran, the
joined read's old answer or `plan_source_changed` refusal is followed by one
read of the new revision once it ends, so the view settles on the new reading
without a click. Its own read refused `plan_source_changed` re-reads the
conversation quota once (no vendor call), so a newer revision gets its slot. A
failed read clears only that revision's reading and says so; a lost link or unlinked copy links to the Usage page.

**MiniMax Code's own login is not auto-matched.** Rainver has no compliant
evidence tying a MiniMax Code login to a plan connection: its managed OAuth
login has no documented quota or account interface, the Host reports only the
copy id (no account or key identity), and an `env_var` auth declaration only
says how a key is supplied, not whose. Matching would need reading the CLI's
private login files or moving a key or reusable fingerprint across channels,
which ADR 0008 and this module forbid, and "the only MiniMax connection" is not
proof. Such copies keep the explicit manual link; once linked, the conversation
picks the link up automatically.

Only exact official HTTPS origins are eligible; custom gateways are excluded.
MiniMax's `api.minimax.cn` uses the same origin's
[`/backend/account/token_plan/remains_percent`](https://platform.minimax.cn/docs/m-plan/usage-rules).
Its interval and weekly `*_used_percent` strings are consumed percentages.
Legacy `api.minimaxi.com` and international `api.minimax.io` keep their
respective `www.minimaxi.com` / `www.minimax.io` `/v1/token_plan/remains`
endpoints and remaining-percentage or count formats.
MiniMax reset times follow MiniMax's own CLI (`mmx-cli` 1.0.28,
`QuotaModelRemain`): `end_time`/`weekly_end_time` are epoch milliseconds and
`remains_time`/`weekly_remains_time` are millisecond durations. A future end
time wins; an end already past, below epoch-millisecond magnitude, or more than
31 days ahead falls back to the duration, and no reset is shown when neither is
plausible. Values are never rescaled by guesswork.
Kimi Code uses `/coding/v1/usages` on `api.kimi.com` / `api.kimi.ai`; Z.ai and
BigModel Coding Plan use `/api/monitor/usage/quota/limit` on `api.z.ai` /
`open.bigmodel.cn`. General Moonshot/prepaid Z.ai balance APIs are not plan
quota and are excluded. Redirects are refused, requests time out after 15s,
and only normalized windows/timestamps leave the collector. Error bodies and
credential-bearing transport errors are not returned or logged. Rainver uses
its own User-Agent, not another client's identity.

Official references (checked 2026-11-07):

- [MiniMax domestic Token Plan](https://platform.minimaxi.com/subscribe/coding-plan)
  and [international Token Plan](https://platform.minimax.io/subscribe/token-plan).
- [Kimi Code API configuration](https://www.kimi.com/code/docs/) and
  [official usage implementation](https://github.com/MoonshotAI/kimi-code/blob/main/packages/oauth/src/managed-usage.ts).
- [Z.ai official usage-query implementation](https://github.com/zai-org/zai-coding-plugins/blob/main/plugins/glm-plan-usage/skills/usage-query-skill/scripts/query-usage.mjs).

MiniMax was verified with the existing test instance's real subscription on
2026-11-07; both 5-hour and weekly readings were returned. Kimi and Z.ai are
implemented from official references and intentionally not account-tested in
this change, per the requested scope. They are labelled unverified in the UI.


### Delivery and verification record

The CLI quota/account presentation is documented in [Credentials](credentials.md#subscription-quota)
and [Hosts](hosts.md); the API-plan implementation was merged to `dev` as
`89203593` on 2026-11-08. Final native-session checks passed: 9 provider-contract
cases, 78 server cases (including real PostgreSQL authorization, credential changes
and route checks), and 65 web cases; affected type checks and server/web builds
also passed. Earlier full-suite runs had unrelated failures and are not evidence
of an entirely green suite. MiniMax's real-account verification and Kimi/Z.ai's
explicitly untested status remain as described above.

The completed subscription-usage implementation plan was retired on 2026-11-08;
its step-by-step implementation and historical test logs remain in Git history.
This guide and the linked owning module guides retain the current behavior,
permissions and supported limits; the retired plan is not an active work queue.

A call whose egress policy carries a send fence (`RetrievalEgressPolicy.authorizeSend`) runs it at
each physical fetch of chat, embedding and rerank (`providerSend`, `providers/invocation/invocation.ts`),
on the `ProviderSendTarget` that fetch uses: the `InvocationTarget`'s Provider, base URL, deployment,
network profile id and `network_profile_digest` (`networkProfileDigest`: the resolved mode, proxy,
bypass list and enabled flag, without the proxy address), the physical endpoint and the request's
model. When the fence resolves, the fetch starts in the same continuation; nothing holds a lock across
the network, so a later revocation refuses only the next send. A guarded fetch never follows a redirect
— `redirect: "manual"` overrides the SDK's options on the default dispatcher, a network profile's
proxy and its bypass alike — and a 3xx answer fails as `provider_redirect_refused`. A fence refusal is
`provider_send_refused` (`ProviderSendRefusedError`, carrying the fence's own error as `refusal`). The
invocation keeps the first refusal of an attempt and rethrows it in place of the error the Provider SDK
wraps the failed fetch in, so neither becomes `provider_network_error`: both are permanent, with no
same-key or network retry, no next key, no structured correction and no fallback Provider, and no pool
key is marked failed. `runBoundedProviderTask` settles them under the same codes (also used for a
refusal of its attempt gate, `authorizeAttempt`, and for the invocation's own pre-send
`retrieval_egress_denied`), which the Run finalization keeps as stable failure reasons. Only a gate's
verdict is a refusal (`isSendFenceVerdict`: an error with a 4xx status, or `JobEffectLeaseLost`, which
keeps its lost-claim meaning); a fence or attempt gate that throws anything else — a database error
included — is `provider_send_admission_failed` (nothing sent, transient) or its own error, never
`provider_send_refused`. Unguarded calls keep the ordinary resilience path.

On managed `project.summary.search` and `project.summary.brief` calls,
every physical fetch rechecks the Space egress setting, the instructing
person's account and Space and Run Project authority, and the active tool
launch. When rerank or synthesis uses a Project summary, managed tools and
Ask Space Think / Project Brief Jobs pin its exact publication, candidate text
and cited Source ownership rows (including a cited Knowledge Source's root and
`sources` row, each walked Claim's root, `claims` row and `claim_sources`
edges, and each walked Artifact's owning Project and `artifacts` row) and recheck indirect Source consent for the
actual route in the same transaction. See the
[retrieval guide](../architecture/CONTEXT_AND_RETRIEVAL_LAYER.md#managed-project-summary-tool-sends)
for the lock order and reply checks.

Bounded durable owners can pass `single_attempt: true` to chat/messages
invocation (or `singleAttempt` to `runBoundedProviderTask`). This permits one
physical attempt only: no same-key retry, key rotation, provider/task fallback,
or structured-output correction call. Failure/usage ledger handling remains
canonical. Omitted options preserve the existing resilience behavior. The
private Research query-evaluation owner uses this to keep unknown sends fenced;
its retained REST migration is not yet connected.


Usage breakdowns compute the page, group count and grand totals in one PostgreSQL grouping
operation over the viewer's authorized events. Dimension choices share one full-access input
set. After a local instance identity exists, metering reads it without updating its singleton row.
