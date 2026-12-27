# Module: Credentials

## Design Statement

Rainver holds exactly one kind of runtime credential: a **managed
subscription** — a Claude Pro/Max or OpenAI Codex OAuth grant an instance admin
completed here, stored as an encrypted database credential and spent through
the in-process provider channel (ADR 0008).

A vendor CLI's login is **not** one of them. A CLI runs only on an execution
host (ADR 0016), and its login lives with the copy on that host — the
built-in host inside `sandbox-runner`, or a paired machine. Nothing is copied,
brokered, or mounted from here, so there is nothing here to broker.

## What this module owns

Managed subscriptions, and only those:

- `GET /api/v1/providers/subscriptions/login/stream?type=anthropic|openai_codex[&connection=new|<provider_id>]`
- `POST /api/v1/providers/subscriptions/login/input?type=…` (an exact transport
  exemption: keystrokes into the live in-process login, never persisted or replayed)
- `POST /api/v1/providers/{provider_id}/subscription/quota` — `provider.subscription.quota.refresh`,
  a system command: the vendor read (and any OAuth refresh under its row lock) runs in the
  worker after commit; the provider is released by `GET /api/v1/system/commands/:commandId`
- `DELETE /api/v1/providers/{provider_id}/subscription` — `provider.subscription.disconnect`,
  transactional (the credential is deleted with the operation's audit and receipt)

The login stream is a stateful GET (cross-site checked, instance admin): it is
an interactive session, not a replayable command, and writes the encrypted
credential only when the vendor login completes. That write is the canonical
writer and rechecks, in its own transaction, that the person is still active,
still an active member of the Space and still the instance admin (and the
Provider it reuses is theirs); otherwise nothing — credential, Provider, grant
— is written and the stream reports a generic failure. The DTO it releases is
read in that same transaction. The `login/input` keystroke relay stays exempt.
The panel keeps the authorization link (or device code) on screen until the
attempt ends: the vendor flow asks for input right after naming the page, and a
browser that blocked the automatic window has no other way there. Every command above is the
instance admin's own, keyed, with the hidden 404 for anyone else
(`SYSTEM_ACTIONS.md` "System settings and tool configuration commands").

### Several accounts of one person

The instance admin can connect several accounts of the same vendor in a Space.
Each is its own ModelProvider with its own credential, models, quota and
refresh state, so it is chosen wherever a Provider is chosen, and renewed,
read and disconnected alone. The login stream's `connection` names the target:

- `new` adds a Provider. Its default name is the first free one of
  "OpenAI Codex subscription", "… 2", "… 3" (serialized per person, Space and
  vendor by an advisory lock); the owner renames it on its Provider card.
- A Provider id signs exactly that one in again, connected or disconnected. It
  must be the person's own managed subscription of that vendor in that Space:
  anything else is the hidden 404 before the vendor is contacted, and the
  write checks it again under the row lock.
- Omitted (an older client): the person's oldest subscription of that vendor,
  else a new one.

Signing in again keeps the Provider's name and default model and only adds to
its model list. For a named target, a sign-in whose credential names a
different vendor account is refused and writes nothing; disconnecting first is
the explicit way to change the account. Only Codex names one
(`accountId`, the ChatGPT workspace), so a Claude account, a different member
of the same ChatGPT workspace, and a second connection to an account already
connected are **not** detected. Two sign-ins of one account stay two
credentials, each refreshed once on its own; their quota is the vendor's one
pool shown twice.

Each sign-in stamps `metadata_json.login_id`. A quota read that started under
an earlier sign-in is dropped instead of being recorded for its replacement. A
login whose stream closed before the write saves nothing. If the connection is
lost after it, the panel re-reads the list, so a retry does not add the
account twice unseen. A person has one live login per vendor, and `login/input`
reaches it only from the Space it was opened in.

An account is never swapped for another by Rainver: one Provider call spends at
most one managed subscription of a vendor ([Provider Policy](provider-policy.md)).
A disconnected Provider keeps its row and `subscription_type`, reports
`has_subscription: false`, and stays visible to its owner only.

### Other members' own accounts

Managed subscription login stays the instance admin's (ADR 0008). Another
member brings their own capacity in two ways that need no admin:

- An API-key Provider of their own (`provider.create`). Only they manage it.
  Creating it grants it to the active Space, so in a shared Space **every
  member can use the key**. There is no "only me" grant. A key meant for one
  person belongs in their personal Space.
- A machine they paired, with the CLI signed in there ([Hosts](hosts.md)). It is
  listed to and controlled by its owner only, and each installation on it holds
  its own login. The built-in Host's login is shared, and the instance admin's
  to manage.

A member hosting their own subscription on the server is not offered. It would
need a change to ADR 0008.

The OAuth flow runs in-process (`providers/subscriptionOAuth.ts`), the quota
read for those credentials is an HTTP call against the vendor's own endpoint
(`providers/subscriptionQuota.ts`), and the access/refresh state is refreshed
by the once-only protocol below. These credentials are owner-only, never pooled, and
never handed to a subprocess: ADR 0008's rule is that a provider key does not
travel through a CLI's environment, and a managed subscription is spent through
the provider proxy instead. Decrypted material is resolved in-process only;
no HTTP route, including `/internal/*`, returns an API key or OAuth token.

## OAuth refresh

`resolveManagedSubscriptionCredential` (`providers/subscriptionOAuth.ts`) is
the only path to a managed subscription's tokens — a Run's provider call
(`ProviderCommandStore.getInvocationTarget`) and the quota system command both
use it. A vendor refresh rotates the grant remotely, so it is treated as a
once-only effect and never runs inside a database transaction:

1. a short transaction locks the credential row; if the access token is not
   within 60 s of expiry it is returned. Otherwise it records
   `metadata_json.oauth_refresh = {state:'in_flight', attempt_id, from, started_at,
   lease_until}` (`from` is the keyed HMAC fingerprint of the refresh token being
   spent, never the token) and commits;
2. the vendor call runs outside every transaction (30 s timeout);
3. a second short transaction stores the new encrypted `secret_ref` and clears
   the record, only if the same attempt is still current (a login meanwhile
   wins; the resolve starts over).

Another caller that finds a live `in_flight` record waits for it (bounded by the
lease), then re-reads. A record whose lease ran out (a crash or lost database
connection between rotation and the local commit) and a vendor call that ended
without a definite refusal (network error, timeout) become `state:'unknown'`:
the old token may already be spent, so it is never sent again, every use answers
`subscription_reconnect_required`, and the admin reconnects (login replaces the
credential and clears the record). A definite vendor refusal (4xx /
`invalid_grant`) clears the record and surfaces the refusal. Only `quota` from
the metadata is ever projected to a DTO.

## What a CLI's login is instead

One copy on one host, logged in on that host:

- The Command Center's host card installs a managed copy, opens its login
  terminal, and reports whether it is logged in and which accounts it holds.
- The login state lives inside that copy's own `HOME`
  (`packages/host-daemon/src/tools.ts`). Keeping the previous
  version directory makes a rollback a step rather than a re-login.
- The control plane never sees the credential, its path, or its contents
  (BOUNDARIES B64). What crosses the wire about it is: logged in or not,
  account ids and kinds, opaque subscription identities, and subscription percentages.

Nothing in the control plane resolves a CLI credential for a Run. A Run
dispatched to a host names the host and the installation; whatever that copy is
logged into is what it uses (B67 — a *backend* override still comes only from
control-plane injection, and the daemon's `filterAmbientEnv` allowlist is what
enforces it). An [added account](hosts.md#several-accounts-for-one-copy) is such an
installation with its own login home; the server knows its random id and name only.
For Antigravity this needs a Host where the CLI keeps its login
[in files](hosts.md#antigravity-login-files) rather than in the machine's keyring.

For a network-enabled Claude subscription Run on Linux, the daemon checks the
installation's file-backed expiry and lets the native CLI renew before
launch if needed. Concurrent launches share preparation of that store.
Claude's background capability probe defers when that store needs renewal.
Only readiness crosses the Host boundary. A rejected login uses the existing
interactive sign-in path, and an unavailable renewal uses the Run's retry
guidance. See the [Host login lifecycle](hosts.md#login-state-one-per-host--installation).
Claude's login status uses the same local expiry and token presence check, so
a native credential file that retains only metadata reports signed out.

## Subscription quota

Two paths, for two kinds of credential:

| Credential | Read by | Cached in |
| --- | --- | --- |
| Managed subscription (held here) | `providers/subscriptionQuota.ts`, in process | the provider row's metadata |
| A CLI copy's own login (held on a host) | `packages/host-daemon/src/usageProbe.ts`, on the host | `host_runtime_usage` |

The host path answers a `usage_probe` frame through the reader declared in
`SUBSCRIPTION_USAGE_PROBES` (`packages/protocol/src/subscriptionUsageProbes.ts`):
Claude's OAuth usage endpoint for `claude_code`, Codex's `app-server`
`account/rateLimits/read` for `codex_cli`, Antigravity’s documented native CLI
status-line quota JSON for `acp_antigravity_acp`
(`packages/host-daemon/src/antigravityUsage.ts`), and Cursor's usage summary
for `acp_cursor` (display only). Any other runtime, including MiniMax Code,
gets "no subscription quota" without its login being read or its CLI being
launched. The control plane does not ask it at all and lists it as unsupported
(`modules/hosts.md`, "Subscription quota"). Its owner may instead link the copy
to their own MiniMax Token Plan connection as an explicit billing source, read
in process by `providers/planUsage` ([Provider Policy](provider-policy.md#api-subscription-plan-quota),
"CLI quota sources"); the plan key never reaches the Host, the CLI or the browser. Only whitelisted account identifiers, login email/workspace display metadata, numbers, reset times and
an unavailable reason come back. The control
plane caches them (`hosts/usageService.ts`), refreshes on a schedule, and folds in
the live reading a finished Run carries. `GET /api/v1/hosts/subscription-usage`
projects the currently authorized connections into account/product/organization
quota pools for the Usage page. Command Center shows the full login email and available workspace name, with an account-handle fallback for older probes, and a
link to that same pool, with exhausted-window notices rather than repeated meters.

Claude identity comes from `/api/oauth/profile` using the quota request's token.
Codex identity comes from its own `account/read` RPC before and after quota,
using the authenticated `account.email` (normalized and hashed locally,
`identity_kind=email`) and selected `workspaceRouting.chatgptAccountId`
(the workspace alone would merge different Team seats). Codex 0.166 does not
return a top-level `userId`; workspace routing requires the existing
`experimentalApi` handshake. Only ChatGPT accounts with both scopes qualify.
Missing fields remain unidentified, not inferred from another login. Its optional auth-file fingerprint
is local only and must remain unchanged across the probe. Antigravity status-line JSON
supplies the signed-in email alongside quotas; the capture hashes it locally,
also reports the full email as separate display metadata, and marks `identity_kind=email`. Missing/older identities
remain separate. A failed optional identity read does not discard measured quota.

Identity and per-window measurement clocks extend the existing cache's JSON
contract; no physical schema migration is needed. Login/logout invalidates its
cache and supersedes in-flight probes. New-account refreshes cannot retain the
old account's model windows. Reads do not probe: the quota page refreshes automatically on entry, and its shared refresh action
updates both CLI and API sections. CLI refresh selects one authorized online
connection per quota pool, skipping offline pools and copies the Host reports
as logged out (a manual per-pool refresh can still ask such a copy, so a new
login is detectable). At most three probes run at once; each pool's card
updates when its own probe finishes, and the projection is re-read after each.
Refresh state (busy, failure) follows the stable copy (host, runtime,
installation), not the pool id: when a probe reports a logout or account switch
and the re-read list moves that copy to another card, its failure moves with it
and never lands on healthy copies left behind. A card stays busy until the list
re-read after its probe is in — when two re-reads overlap, until the read that
is actually adopted (the later one) is in — and automatic and manual per-pool
refreshes share the same three slots. A 401/403 on the list itself ends the
refresh cycle: queued probes are not sent and no card stays busy; a single
copy's 404 removes only that copy and the queue continues.
A refusal of access (401/403/404) removes that pool's readings; any other
failure — network, 5xx, 409, 422, or a transient Host answer kept on the server
— keeps the card with its last readings and original measurement times, shows
the failure on that card, and leaves its per-pool refresh as the retry. A
failed re-read of the list keeps the cards already shown unless access was
refused. Other pools are unaffected. Per-pool refresh uses the existing
Host-owner / built-in-instance-admin endpoint; the server joins concurrent
probes of the same copy.
The Claude Code quota probe uses the existing access token. If access is
missing or expired and a usable refresh token remains, the probe waits for
native renewal. The server keeps the previous quota, account and measurement
time and displays the renewal message. An unreadable credential file is also
temporary. A confirmed missing login, expired grant or account change ends the
reading. [Host OAuth logs](hosts.md#login-state-one-per-host--installation)
record which condition applied.

Private Host names/readings are filtered before account grouping; the built-in
quota remains instance-admin readable under the existing quota gate. Historical
Token accounting and Room admission rules are unchanged. API-key plan collectors now have an owner-only, in-process path in
`providers/planUsage/`; see [Provider Policy](provider-policy.md#api-subscription-plan-quota).
Managed OAuth Providers retain their separate existing quota path.

## Related

- [ADR 0008 — credential channel isolation](../decisions/0008-credential-channel-isolation.md)
- [ADR 0016 — execution hosts](../decisions/0016-control-plane-execution-hosts.md)
- [modules/hosts.md](hosts.md) — the host card, installations and logins
- [architecture/CREDENTIAL_STORAGE.md](../architecture/CREDENTIAL_STORAGE.md)

Login display metadata uses `account_display` independently of opaque pool keys.
Claude uses the authenticated profile’s account email and organization name;
Codex uses account/read email and workspaceName; Antigravity uses the same native
status-line email as quota. No credential field is returned. Display names never
enter the grouping key, and missing workspace identity may still show a known
email without merging connections. Host-owner/server-admin gates apply to the
full email exactly as they do to quota. Older caches show the existing handle
until their Host is updated and quota refreshed. OpenCode has no independent
subscription quota/login-email probe; no email is inferred for it.

Personal [WeChat notification bindings](notifications.md) are encrypted
connector credentials. The notification worker spends them on iLink calls
through the server, and Runs and CLI subprocesses have no credential channel
for them.
