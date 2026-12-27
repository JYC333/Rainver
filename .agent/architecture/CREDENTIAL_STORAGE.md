# Credential Storage

The system stores secrets in **four distinct channels**, and deliberately does
not store a fourth. Do not conflate them.

| Channel | What | Where stored | Doc |
|---|---|---|---|
| **ModelProvider API key** | API keys for in-process LLM calls (OpenAI, Anthropic, …) | AES-256-GCM ciphertext in a DB `Credential` row | this doc |
| **Managed subscription OAuth** | Instance-admin Claude Pro/Max and OpenAI Codex subscription credentials for in-process calls | AES-256-GCM OAuth envelope in a DB `Credential` row | this doc |
| **Gmail OAuth (personal, read-only)** | A person's Gmail `gmail.readonly` refresh/access token pair for their own connection | AES-256-GCM in the same `credentials` table, `credential_type="gmail_oauth"`, `secret_ref` prefix `gmail_oauth:v1:`, AAD bound to credential and its original connection ID; one unscoped credential per owner and Gmail account, shared by the owner’s Space bindings; deleted on disconnect, never sent to Google's revoke endpoint | [modules/sources.md](../modules/sources.md) "Personal Gmail connections" |
| **Custom Source fetch credential** | Header-based credential (API key / bearer token) for an Sources Custom Source's outbound fetches | AES-256-GCM ciphertext in the same DB `credentials` table, distinct `credential_type` and `secret_ref` prefix | [modules/sources.md](../modules/sources.md), [architecture/SOURCE_CUSTOM_SOURCE_HANDLERS.md](SOURCE_CUSTOM_SOURCE_HANDLERS.md) |

A vendor CLI's login is the one Rainver does **not** hold. A CLI runs only on
an execution host (ADR 0016), and its login lives inside that copy's own
`HOME` on that host — never copied here, never brokered per run, never on a
path the control plane knows (BOUNDARIES B64).

A personal ordinary-tool account (the official `lark-cli`) is the same kind:
- **Where it lives.** It stays on the Host, under the daemon's
  `ordinary-tool-state/<tool>/<key>/`. The key is derived from the Rainver
  user, and the control plane never learns a path.
- **What Rainver keeps.** Nothing of the credential is stored, logged or
  audited. Only the protocol fields cross the wire:
  - a status summary;
  - during setup or login, the official authorization link, the user code
    and its expiry, sent to that person alone;
  - the session's end, with a fixed-text error.
- **In Runs.** A Run of that person may use it from inside the namespace, and
  the CLI refreshes it in place.
- **Logout.** It clears the local token. Remote revocation is attempted by
  the CLI but not confirmed.

See [modules/hosts.md](../modules/hosts.md), "Personal ordinary-tool
accounts" and "Ordinary tools in Runs".

This doc covers the **ModelProvider API key** and **managed subscription OAuth**
channels used by bounded server-owned ProviderTask calls and the authorized
ACP ModelProvider proxy path. Agent Runs do not execute through a Provider
adapter in the Server. There is no public Provider Chat execution route;
Agent-facing context reaches ACP through Runtime Context Delivery.
The **Custom Source fetch credential** channel reuses this channel's DB table and master key
(`server/src/modules/sources/customSources/customSourceCredentialCrypto.ts`,
`server/src/modules/sources/customSources/customSourceCredentialService.ts`) but is functionally distinct: it
resolves to a request header injected only by the trusted Custom Source fetch layer
(`customSourceEndpointFetch.ts`, `customSourcePipelineInterpreter.ts`), never by generated or
interpreted handler code, and it is never pooled/rotated the way ModelProvider keys are.

The **Gmail OAuth** channel (`server/src/modules/sources/gmail/gmailCredentialCrypto.ts`,
`gmailConnections.ts`, `gmailTokenRefresh.ts`) also reuses the table and master
key with its own envelope. Its AAD (`gmail_oauth:v1|credential_id|connection_id`)
stops a ciphertext moving to another row. Gmail page cursors are signed (not
encrypted) with a separate HKDF(master key, "gmail-cursor-v1") key and carry no
token. The credential resolves only for the connection
owner in the same Space while the connection is `active` and links to it; an
owner-deleted credential never resolves. Disconnect, forget and reauth delete
the row instead of relying on `ON DELETE SET NULL`. Tokens stay in the server
process: they are not pooled, not put in any environment, Job, receipt or log,
and not returned by any route. Disconnect, forget and reauth remove the
persistent copy (the credential row) only. A request already holding a token in
memory is not recalled: a refresh or code exchange rechecks current authority
immediately before its POST (after DNS) and sends nothing once that check fails,
but a writer committing between that check and the dispatch still sees that one
request go out, and its result is discarded at settlement; access tokens already
issued stay valid at Google until they expire. Rainver does not revoke Gmail
grants at Google (a grant is per client + account and can back other
connections), so the person removes the grant in their Google Account.
Refresh uses its own once-only protocol, keyed by connection generation, and
requires the owner's current active Space membership.

## At-rest encryption

- **Cipher:** AES-256-GCM (`server/src/modules/providers/secretRefCrypto.ts`). Plaintext → `(ciphertext, nonce)`, both base64.
- **Master key:** a 32-byte random key in a file on disk at
  `RAINVER_HOME/secrets/provider_keys.key` (auto-generated on first use, `chmod 0600`).
  Creation is exclusive (`wx`): two first writers — two credentials saved at
  once on a fresh instance — end with one key, the loser re-reading the
  winner's, because a second write overwriting the first key would leave
  what the first had already encrypted undecryptable for good.
  **The master key is NOT in the database.** A database-only compromise does not reveal keys —
  the on-disk key file is also required.

## Database layout

The plaintext API key is **never** stored. The encrypted material lives in:

| Table | Field | Holds |
|---|---|---|
| `model_providers` | `owner_user_id`, `credential_id` (FK) | user-owned provider resource and pointer to the **primary** Credential row. `config_json` does **not** contain the key (any `encrypted_key` is popped before persist). |
| `credentials` | `owner_user_id`, `secret_ref`, `metadata_json` | user-owned encrypted material. API keys use `model_provider_api_key:v1:…` with `credential_type="api_key"`. Managed subscriptions use `model_provider_oauth:v1:…` with `credential_type="subscription_oauth"`; only secret-free quota snapshots live in provider metadata. |
| `model_provider_space_grants` | grant metadata | explicit provider-to-space grants. Grant rows carry active-space `enabled`, `is_default`, and `network_profile_id` semantics. |
| `model_provider_credentials` | pool membership | 1→N credential **pool** per provider: position, enabled, rotation health (`healthy`, `cooldown_until`, `last_failure_class`, request/failure counters). Holds **no secret material** — only FKs to `credentials`. The primary credential is lazily enrolled as the position-0 member. |
| `provider_task_policies` | per-task chains | one ordered provider/model chain per (space, task) for auxiliary tasks (reflector, checkpoint extractor, …). No secret material. |

`secret_ref` scheme is defined in
`server/src/modules/providers/secretRefCrypto.ts`
(`encryptModelProviderApiKeySecretRefV1` / `decryptModelProviderApiKeySecretRefV1`;
subscription OAuth uses the matching `...OAuthSecretRefV1` pair).

Rotation strategy (`fill_first` | `round_robin` | `least_used` | `random`) and the
provider fallback chain (`fallback_provider_ids`) remain provider-level
configuration in `model_providers.config_json`. Default provider selection and
NetworkProfile routing are active-space grant fields.

CLI login state is not in these tables at all, and there is no broker: as the
header says, it lives with the copy on the host that runs it. Nothing here
pools it, rotates it, references it from a pool table, or copies it into a
run-private `HOME`. Subscription quota is read **on the host**, by the daemon,
against that copy's own login (`packages/host-daemon/src/usageProbe.ts`); what
reaches the control plane is a percentage and a reset time, cached per host ×
adapter × installation in `host_runtime_usage` — never a credential. An added CLI
account is an installation with its own login home on that Host
([Several accounts for one copy](../modules/hosts.md#several-accounts-for-one-copy)).

Claude CLI Runs share that installation's native credential directory through
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, while `CLAUDE_CONFIG_DIR` continues to isolate
sessions and auto-memory by Agent × container. Credential writes and refresh
locks therefore share one location; old profile credential files are not moved
back based on modification time. No credential bytes pass through the daemon's
profile materializer or environment. Strict Runs see the login HOME read-only;
vendor login/helpers outside the namespace own renewal there.

Managed subscription OAuth is also never pooled or rotated. Only the configured
instance admin may connect, refresh quota, or disconnect it. The resulting
provider remains owner-bound (connected or disconnected), and several accounts of
one vendor are separate Providers with separate credentials
([Credentials](../modules/credentials.md#several-accounts-of-one-person)):
another space member cannot list it, receive its
access token, trigger token refresh, or invoke through it. Refresh is performed
under a database row lock so concurrent server processes cannot race refresh-token
rotation. It never reads or mutates Claude Code or Codex CLI profile files.

## Save flow

Providers page → `POST /api/v1/providers` with `api_key` →
`server/src/modules/providers/commands/store.ts`: encrypt API key
→ encode `secret_ref` → create/replace a `Credential` row → set
`ModelProvider.credential_id` → create an enabled grant to the active space.
Only the provider owner can edit provider metadata or API-key material.

Managed subscription flow → `GET /api/v1/providers/subscriptions/login/stream`
→ pi-ai OAuth for Claude or OpenAI Codex → encrypt the returned access/refresh
credential → create an owner-bound ModelProvider and active-space grant, or renew
the credential of the one the login names. Quota
refresh and disconnect use the provider-specific subscription endpoints; public
DTOs expose only connection state and quota percentages/reset timestamps.

## Runtime resolution

`server/src/modules/providers/commands/store.ts` (`resolveProviderApiKey` /
`resolveCredentialApiKey`) is the canonical resolver. It first resolves an enabled `model_provider_space_grants` row for
the active run space, then loads the `Credential` → `decryptModelProviderApiKeySecretRefV1`
→ AES-GCM decrypt with the on-disk master key → returns plaintext. The
decrypted key is passed to provider invocation **as a parameter** and is never
written to `process.env` — per [ADR 0008](../decisions/0008-credential-channel-isolation.md)
it cannot leak into a CLI subprocess environment. The server store draws keys
from the credential pool with rotation/cooldown state and the same master-key
file. Exactly one side decides credential release: the server. Callers that
need a key (the provider proxy, in-process completion) call the store in the
same process. Internal HTTP routes must not return decrypted keys. Do not
add a route that returns a decrypted provider key.

For a managed subscription provider, the same resolver verifies the invoking
subject is the provider owner, decrypts the OAuth envelope in-process, refreshes
it under `SELECT … FOR UPDATE` when near expiry, and passes the access token only
to pi-ai's Anthropic Messages or OpenAI Codex Responses transport. Subscription
credentials never enter API-key pools or subprocess environments.

Claude-compatible CLI provider bindings use the same invariant. The Claude
subprocess receives only a short-lived provider-proxy lease token through
`ANTHROPIC_AUTH_TOKEN`; the proxy resolves the real ModelProvider API key
inside the server process and replaces the lease token before forwarding the
request upstream. The proxy URL is not loopback by default inside Compose: the process binds
`PROVIDER_PROXY_LISTEN_HOST` (`0.0.0.0` in Compose so `sandbox-runner` can
reach `SANDBOX_RUNNER_SERVER_HOST`; `127.0.0.1` otherwise). Host publishing is
still `PROVIDER_PROXY_BIND` (loopback by default). Reaching it from a paired
execution host additionally requires `PROVIDER_PROXY_PORT` (a fixed port, since
an OS-assigned one moves on restart) and an address that host can use: its
per-host override, else `PROVIDER_PROXY_EXTERNAL_BASE_URL`, else one derived
from an `http:` `PUBLIC_BASE_URL`. With none, a bound remote run fails with a
stated reason rather than receiving a URL it cannot resolve. The built-in host
always uses the in-network listener. A remote run's
lease carries the Host it was issued for, so revoking that Host revokes the
lease rather than leaving it live until its TTL;
[ADR 0008](../decisions/0008-credential-channel-isolation.md) §4 states the
lease's real scope and why transport protection of the token is a deployment
property rather than a channel-isolation one.

Codex OpenAI-compatible CLI provider bindings follow the same invariant. For a
selected Codex provider the server renders (`runs/remoteProviderBinding.ts`),
and the daemon writes into the Agent × container profile directory it owns
(`packages/host-daemon/src/providerBinding.ts`), a `.codex/config.toml` whose
`experimental_bearer_token` is the short-lived provider-proxy lease token —
never the ModelProvider API key — plus the model catalog that config names;
`CODEX_HOME` points at that profile. The directory is reused across Runs and
never deleted, because it holds the runtime's conversation state; only the
named files are rewritten per Run, so the previous Run's dead lease token
remains on disk in a 0700 directory on the user's own machine. A bound Run
gets no login link (`login_link: null`): the lease is its backend. An unbound,
host-login Run gets a symlink (hard link on Windows) from its profile to the
copy's own `auth.json` instead of a copy, so the daemon never reads the
credential bytes. OpenCode 2.x keeps accounts in its session database, so an
unbound Run gets no native account at all
([hosts](../modules/hosts.md#embedded-logins-opencode-2x)). The proxy resolves the real key inside the server process
and forwards the request to the configured `openai_compatible_base_url`.

## Invariants

- Plaintext key exists only transiently in memory at decrypt time; never in the DB, `config_json`,
  environment variables, or logs (`server/src/modules/runs/evidenceRedaction.ts` redacts RunStep/artifact content).
- The API never returns the key, including `/internal/*`. `ModelProviderOut`
  exposes only `has_api_key: bool`, ownership metadata, and active grant
  metadata; editing supports *replacing* the key, not reading it. Response
  contracts also reject `secret`, `access_token`, and `refresh_token`.
- A provider or credential that lacks an enabled active-space grant fails closed
  before secret resolution.
- Managed OAuth credentials are instance-admin connected, owner-only at use time,
  and isolated from CLI login profiles and API-key rotation pools.
- Guarded by server provider/runtime adapter tests (adapters must not read ambient `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`)
  and runtime governance redaction tests.

## Current limitation

The master key is a **local-file symmetric key**, not KMS/HSM-managed. Consequences:

- Whoever can read both `RAINVER_HOME/secrets/provider_keys.key` and the database can decrypt all
  keys — keep sensitive recovery archives (`secrets/` plus the reviewed mode `.env` snapshot)
  separate from normal DB/data backups; combining them
  carries decryptable material.
- This is appropriate for a single self-hosted instance. KMS/HSM envelope
  encryption is not implemented.
