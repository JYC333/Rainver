# Agent Runtime Profile Routing

Routing deterministically selects an eligible `AgentRuntimeProfile` before an
Agent Run is dispatched. It selects the deployment Profile as a unit; it does
not independently choose a model, credential, or Host, and it grants no
permissions.

## Candidate scope and authority

`PgRouteDecisionRepository` loads Profiles belonging to the Run's Agent,
validates Provider eligibility for the Run's responsible user, and resolves
the execution target from the Profile. An ordinary Agent Run admits any
Profile that names a complete execution target — Host, workspace mode and
installed copy — whether that Host is the built-in Server Runtime or a paired
Host. The Conversation HostThread is not on this path. A paired Host still is.
A Conversation or Task with a pinned Host thread is limited to
that thread's Host, workspace mode/location and runtime key. The pinned thread
must belong to the Run: a Room Conversation thread by its Space and session, a
direct-chat thread by its person and its Agent's Space (direct threads carry no
`space_id`), a Task thread by the Run's Task. A Conversation
uses its persisted backend snapshot rather than rebinding to later Profile or
Provider edits, so `credential_available` is recomputed from that snapshot's own
backend mode and Provider instead of being inherited from the Profile's, and a
snapshot whose backend mode is neither mode is refused
(`conversation_backend_mode_invalid`) rather than read as `runtime_native` —
`session_conversation_backends` carries the Profile's backend-mode and binding
CHECKs on the columns it freezes.

[Project Task admission](../modules/hosts.md#who-may-dispatch) checks the
caller. For candidate Host permission, [`routeRun`](../../server/src/modules/routing/repository.ts)
passes `run.owner_user_id ?? null` to `listCandidates`. `candidateFromRow` sets
`host_dispatch_permitted` for the built-in Server Host or a non-null Host
owner matching that value. A pinned Conversation keeps this flag even when
its Provider check falls back to `run.instructed_by_user_id`.

The candidate's `runtime_key` must resolve to an implemented ACP runtime. The
selected Profile determines the runtime, backend mode, Provider/model (when
`model_provider`), Host and installation. `AgentVersion` supplies task
capabilities and risk constraints only; it is not a fallback for missing
Profile fields. Capability declarations are read from the Agent's current
`AgentVersion` — a Runtime Profile is deployment authority and never restates
what the Agent may be asked to do. Routing checks credential eligibility
before scoring. [Provider policy](../modules/provider-policy.md) requires a
separate [spend decision](EXECUTION_MODEL.md#runtime-policy-gates) by
`authorizeCredentialSpend` before issuing a Provider proxy lease.

| Backend mode | `credential_available` at selection |
|---|---|
| `model_provider` | The bound Provider and its grant for the Run's Space must both be enabled. The Provider must support chat and pass the [credential check](../../server/src/modules/providers/eligibility.ts) below. |
| `runtime_native` | True because `routeRun` first filters both modes to `host_bound` candidates (Host, workspace mode and installation, [B46](../BOUNDARIES.md#cli-credential-boundaries)). This flag does not verify a [native login](../modules/runtime-adapters.md#credentials-and-backend-modes). |

A primary `subscription_oauth` qualifies if the user id matches the Provider
owner. A missing or mismatched id disqualifies that Provider outright.
A pooled API key must be enabled and outside cooldown regardless of `healthy`.
A primary API key qualifies independently only until enrolled in that pool.
Any eligible API key in the pool satisfies the credential check even while
the primary API key is cooling down. This cannot bypass the OAuth owner check.
[Chat vendors](../../server/src/modules/providers/vendors.ts) with
`apiKeyRequired` and `subscriptionOnly` both false (`ollama` and
`openai_compatible`) need no credential for routing.

Ordinary Profiles use `run.owner_user_id ?? null`. A pinned Conversation's
Provider check uses `run.owner_user_id ?? run.instructed_by_user_id ?? null`.
If the snapshot names an ineligible Provider, `routeRun` raises
`conversation_model_provider_unavailable` before selection, without writing
a new [decision](#durable-decision-and-failure-behavior). The selector adds
`credential_unavailable` to the rejection reasons for each candidate with
`credential_available: false`.

## Admission, scoring and retry

[Hard filters](../../server/src/modules/routing/router.ts) check Host dispatch
permission, credentials, runtime and explicit Profile selection, retry exclusions
and fallback membership, required capabilities and tools, execution mode,
isolation and trust. Hints can raise but cannot lower sandbox and trust requirements.
`agentic_files` and `code_execution` require `requires_file_access`. For a
`critical` local CLI the sandbox check uses `one_shot_docker` and requires
`supports_one_shot_docker` regardless of sandbox rank. It starts no container.

[`routeRun`](../../server/src/modules/routing/repository.ts) passes one
`workspace_available` flag for the entire candidate set. It is true if
`run.project_folder_id` is set or any candidate is Host-bound.
Only Host-bound candidates reach selection, so every nonempty set passes
this check without proving a persistent checkout exists. With a false flag,
`requiresPersistentWorkspace` rejects a candidate
(`workspace_or_file_access_unavailable`) only if it declares
`requires_workspace_for_execution`, the combined Run and hint sandbox is
`worktree`, or risk is exactly `high` and its `minimum_sandbox_level` differs
from `none`.

A disabled Profile (`candidate_disabled`), an unimplemented or non-ACP runtime
(`runtime_not_runnable`) and an unready installation
(`runtime_installation_not_ready`) have distinct remedies.
`isRuntimeInstallationReady` returns true for non-Server targets. On the Server
it rejects missing or `managed:pending` ids and requires a matching copy under
the runtime key in normalized Host capabilities. Only a listed `own` copy is
exempt from `health_check_protocol === "acp"`.
[Automation preflight](../../server/src/modules/automations/service.ts)
uses the same installation check when the runtime key and Profile id are
present. Passing preflight does not guarantee routing success.

### Effective trust

`effectiveTrustLevel` starts from `baseline_trust_level` in the
[runtime spec](../../server/src/modules/runtimeAdapters/specs.ts). All current
baselines are `low`. The function preserves a `high` baseline on any target.
Capability declarations do not raise trust. Pinned Conversations use the
same `host_dispatch_permitted` flag to compute the Host floor.

| Execution target | Effective trust |
|---|---|
| Built-in strict Server Host (`server`) | At least `medium` |
| Paired Host (`remote`) with `host_dispatch_permitted` | At least `medium` |
| Paired Host with missing or mismatched ownership | Runtime baseline |
| No Host | Runtime baseline (excluded by `routeRun` before selection) |

The Server Host's floor rests on a fresh rootless bubblewrap namespace per
Run. The paired Host's floor reflects the owner's trust in their machine
([ADR 0016 §§2–3](../decisions/0016-control-plane-execution-hosts.md)).
It implies no containment. Both native launches and
[personal namespaces](../modules/hosts.md#personal-namespaces) remain owner-only.

The [selector](../../server/src/modules/routing/router.ts) requires the
stricter of the Run contract's risk minimum and `hints.minimum_trust_level`.
Risk alone requires `low` for `low`, `medium` for `medium` and `high` for
`high` or `critical`. Either Host floor meets the default AgentVersion's
`medium` risk minimum. No current candidate meets `high`, whether required
by risk or a hint.

Only candidates within the Run's Host, workspace and backend scope reach
the selector. It collects all applicable rejection reasons per candidate.
For example, a paired Host without an owner match fails with
`execution_host_not_permitted` even at low risk. With today's baseline and a
`medium` minimum it also fails with `trust_level_too_low`. Only candidates
that pass every hard filter compete on score.

### Scoring and retry

An `explicit` request pins the Profile. Other Profile preferences are soft.
A pinned Host thread still requires the requested Profile. Without a Profile
hint, `routeRun` uses `run.runtime_profile_id` as the preference alongside
the request (`requested_runtime_profile_id`). Execution shape only gates admission.

The [selector](../../server/src/modules/routing/router.ts) sums these terms
for each survivor. Matching both request and hint earns each bonus only once.

| Term | Points |
|---|---|
| `profile_preference` | +25 for the requested or hinted Profile |
| `preference` | +20 for a requested or hinted runtime key. Nonempty request `runtime_keys` also restrict eligibility. `routeRun` omits them. |
| `default_profile` | +3 for a default Profile. For `system_assistant`, either the Profile or its Space Provider grant can mark it default. |
| `verification_pass_rate` | `20 × pass rate`, using 0.5 below three Runs |
| `cost`, `latency` | `max(-10, 5 − USD)` and `max(-10, 5 − ms / 1000)` respectively, 0 for a missing estimate |
| `cost_budget`, `latency_budget` | +4 each when both values exist and the estimate ≤ its hint budget |

[History](../../server/src/modules/routing/repository.ts) groups Runs by runtime
key within the same Space and Agent. It includes only `succeeded`, `degraded`
or `failed` Runs created in the last 90 days with verification results. A Run
passes if all results passed. Estimates average non-null per-Run estimated cost
sums from `token_usage_events` and `runtime_seconds × 1000` independently,
without the three-Run minimum.

A default Profile can outscore a soft preference on total points, even though
its +3 alone cannot outweigh +25. The fallback chain lists all survivors,
winner first, by descending total, descending pass rate, then ascending
Profile id (`localeCompare`). For an existing decision on the same attempt,
`routeRun` reuses the persisted selection only if still eligible. Otherwise
it fails closed.

For ordinary retries, `routeRun` subtracts every previously selected Profile
of this Run from the latest prior chain. A nonempty remainder limits membership
and undergoes fresh filtering and scoring. With no remainder, neither retry
exclusions nor chain membership restrict selection. The previous Profile is
not guaranteed and all other hard constraints still apply.

One retry rule preserves the latest prior chain and permits only its selected
Profile, which must still qualify. It requires that selection to exist and the
[Supervisor](RUNS_AND_OUTPUTS.md#attempts-cancellation-and-supervision) to specify
`retry_same_route` with reason `execution_controller_lost` for this attempt.
The label alone, including on quota recovery, gives no such guarantee.

## Tool and capability channels

Candidates inherit capabilities from the Agent's current `AgentVersion`,
even for a pinned Conversation. To build requirements, `routeRun` filters only
`run.capabilities_json`, removing registered System Action ids and ids matching
`plugin.<package>.<entity>.<operation>` (exactly four nonempty segments).
The selector combines the remainder with `required_capabilities` from the
contract's merged `route_hints_json`. Even a filtered id must match if a hint
requires it (`required_capability_missing`). System Action authorization
still depends on the Run's permission snapshot and call-time policy.

`routeRun` passes `required_tools: []` directly. A candidate missing any tool
required by the merged hints fails with `required_tool_missing`. Both current
Profiles and pinned Conversation snapshots supply `tools ?? tool_ids` from
`runtime_config_json`. Fallback applies only when `tools` is absent or null.
An empty array or malformed value such as a string declares no tools. These
declarations grant no permissions and provide no verified inventory. The
inventory and producer contract remains
in [backlog C3.2](../plans/backlog.md#c32--routing-cannot-express-a-provider-or-model-requirement).

## Durable decision and failure behavior

For a new decision, `routeRun` writes `selected` or `no_route` to
`route_decisions.status`. With no eligible candidate it stores the selector's
summary in `reason` and individual rejections in `rejected_json` (empty if no
candidates reached the selector), then throws `route_no_candidate` before
dispatch. Earlier failures such as an invalid pinned Conversation mode can
leave no decision.

On the default pool-backed dispatch path, `routeRun` inserts or reuses a
`selected` decision before the final pinned Host thread check. A mismatch
here raises `task_runtime_profile_changed` for a Task thread
(`taskThreadRun`) or `conversation_runtime_profile_changed` otherwise.
The decision can remain even though this attempt neither updates the Run's
route nor dispatches the Run. Only after the check does `routeRun` write
the decision id, selected Profile id, runtime key and
`runtime_profile_snapshot_json` to the Run, preserving `requested_runtime_profile_id`.
The [Run projection](../../server/src/modules/sessions/runtimeProfileSnapshot.ts)
extends the Conversation snapshot with the execution target.

Before checking the dispatch contract, [orchestration](../../server/src/modules/runs/orchestrationService.ts)
requires `execution_kind = agent`, Run fields `agent_id`, `agent_version_id`,
`runtime_profile_id` and `runtime_key`, and a matching snapshot runtime key.
Snapshot `backend_mode` must be `runtime_native` or `model_provider`. The latter
also requires nonblank strings for `model_provider_id` and `model_name`.
Failure blocks Agent dispatch with `run_runtime_profile_snapshot_missing`.
For a missing mode, the [binding resolver](../../server/src/modules/runs/remoteProviderBinding.ts)
alone would return `null`. The earlier check prevents fallback to Host login
on this path.

`GET /api/v1/runs/:runId/route-decision` and the personal Assistant's
`runs.route_decision` [share a read](../../server/src/modules/routing/personReads.ts).
After `getVisibleRun`, it takes the first row by `attempt_number DESC, created_at DESC`.
An invisible or absent Run and a missing decision each yield HTTP 404.
The page receives the full row, including reason, hints, candidates, rejections,
fallback chain and score traces. The model receives only `id`, `run_id`,
`attempt_number`, `status`, `selected_runtime_profile_id`, `selected_runtime_key`,
`selected_model_provider_id` and `created_at`.

Provider id and model name are attributes of the selected Profile, not
independent dimensions in the scoring function. A caller that requires a
specific Provider/model must select the corresponding Profile explicitly.

See [AGENT_RUNTIME_AUTHORITY.md](AGENT_RUNTIME_AUTHORITY.md) for ownership and
[RUNS_AND_OUTPUTS.md](RUNS_AND_OUTPUTS.md) for the Run contract.
