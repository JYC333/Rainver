# Verification Engine

The engine is the completion authority for deterministic checks declared by a
Run contract or a Project Folder validation plan. `RunEvaluation` remains the post-run classifier;
it must consume verification facts rather than infer completion from exit code.

Ordinary conversation Runs do not inherit the Folder's default recipe, test/build
commands, required checks or artifact expectations. Explicit contract checks and
named recipe references still apply, as do forbidden-path protections. Task
execution and merge verification retain Folder defaults. Plain required-output
labels copied from a Task are checked by Task settlement against attached
artifact types. Explicit Run checks still run against that Run’s evidence.
Command startup errors are reported as checks that could not run, with the first
specific cause retained in grouped summaries. Host commands carry the runtime
tree identity together with the installation for namespace resolution.

## Ownership and lifecycle

The Runs module owns the engine and the `verification_results` table. A run's
orchestration path evaluates checks in two phases, both before the server
removes a working directory it prepared: `pre_materialization` checks run on
the adapter output, and only if they pass are artifacts/proposals materialized
and the code patch collected; `post_materialization` checks
(`artifact_exists`, `proposal_created`, and `code_patch:*` declarations) then
run against the materialized items:

```text
adapter → verify (pre) → materialize outputs → collect code patch → verify (post) → terminal write
                                                                         ↓
                                                               RunEvaluation / TaskEvaluation
```

Each result is keyed by `(run_id, attempt_number, verifier_type,
verifier_version)` and stores status (`passed`, `failed`, `skipped`, or
`error`), a bounded summary, safe evidence references, verifier details, and
timestamps. Re-running the same engine version within one attempt upserts that
attempt's result for idempotent execution; a Supervisor retry writes new rows
for the next attempt and never overwrites a prior attempt's results. Reads
(evaluation and the run detail API) return the current attempt's rows, so a
retry that failed before verification yields an incomplete set instead of
borrowing the previous attempt's evidence. Raw stdout/stderr, full patches,
credentials, and file contents are not persisted.

## Deterministic verifier catalog

The current engine supports:

- `command`, `test`, `lint`, `typecheck`: argv commands from an enabled
  `ValidationRecipe` or Project Folder Execution Config, sent to the execution
  host that holds the Run's workspace as a `command_run` frame and executed
  without a shell, with bounded timeout/output and a minimal environment.
  Overflow is `failed`, never successful partial evidence. The frame sets no
  `isolation`. The built-in host wraps each command in a bubblewrap namespace
  of its own, not the Run's: the main workspace is writable, a `read`
  attachment is read-only, and there is no network. A paired host runs the
  command natively under its owner's trust, with that machine's network access,
  which is what makes verification available there. Only when an attachment is
  `read` does it use the same kind of namespace, and then it never falls back to
  a native run. If a namespace cannot be set up, on either kind of host, the
  command does not run. A check of these four types is then `error`, and so is
  `file_exists`, whether the host cannot provide or prepare the namespace or
  bubblewrap ends, or is stopped for what it prints, before it is built. If the
  check's time limit stops it before that, these four types are `failed`, as for
  any time limit, and `file_exists` is `error`. If it is built and only the
  command cannot be executed in it, the check is `failed`.

A recipe's argv is executed on that host, so a recipe is code rather than data
(B13). The engine refuses shell metacharacters, but that bounds nothing for a
`spawn` without a shell — what bounds it is who may author a recipe, which is
Project write access.

- `file_exists`, `file_changed`, `diff_scope`, `no_forbidden_change`: asked of
  the host the same way — `test -e` and `git diff`/`git status` through that
  one channel, rather than `stat` and git against a server path that a Run on
  another machine never had. An execution Task Run on an execution host is
  asked about in its Task's worktree, and `git diff` compares against the
  commit that worktree stood at when the Run started (the daemon reports it on
  `complete`), so commits the Agent made itself count as its change
  ([hosts.md](../modules/hosts.md), "Location lease, Task worktrees and
  `git_after`"). Both are read NUL-separated, with every untracked file
  listed (not just its new directory) and both ends of a rename, so a file
  moved away from a forbidden path still counts as changing it. Path
  patterns are exact paths or globs; a bare file name in `forbidden_paths`
  also matches that name in any directory (the conservative direction),
  while in `diff_scope`'s `allowed_paths` it means only that path;
- a done Task's merge asks the Task's checks again of its merged worktree
  (`verifyTaskWorkspace`): only the checks a workspace can answer — commands,
  tests, lint, typecheck, file and git checks, recipe refs — declared from the
  Task's latest execution Run's contract and the Folder's recipe, git-backed
  ones against the main branch the Task commit sits on. The results gate the
  merge; a failing gate records its failed checks on the merge (and its
  `task.merge_blocked` event), never on that Run; and a check that could not
  run (skipped) fails the gate ([hosts.md](../modules/hosts.md), "Merging a
  done Task");
- `artifact_exists`, `artifact_schema`, `output_schema`: materialization and
  bounded JSON-schema checks;
- `proposal_created`: proposal materialization evidence.

Code-patch collection records structural validation metadata. The engine then
asks the same host to inspect git diff/status, then checks that a
collected patch changed files and did not touch Project Folder
Execution Config-forbidden paths. A patch proposal is never marked as validated merely
because git text collection succeeded.

`manual_review` and `model_judge` return `skipped`. A skipped result cannot
make a run pass. Do not implement `model_judge` with the same model that
generated the output.

Workflow/Plan nodes may declare `verification_recipe_refs`. The run contract
propagates these references in route hints, the repository resolves enabled
recipes in the same space, and missing references become deterministic error
results. A recipe reference is therefore an executable verification input, not
just stored metadata.

Root and integration verification are implemented by the Plan graph layer.
Integration nodes verify completed dependency evaluations, while the root
records dependency closure, child evaluation, and cross-node output-shape
checks before it can become succeeded.

## Reuse in automatic merges

For a configured conversation merge or a person's explicit one-time Git
check selection, `conversationPlanReader` omits inherited
Folder commands and the Folder's default recipe. It preserves explicit Run
requirements, named recipe references and forbidden paths. It adds
`git diff --check HEAD~1 HEAD --` over the controlled candidate's complete
delta from its first parent (the target) and any selected affected or full
commands. The same declarations feed command receipts and the plan check
before finish. A changed policy invalidates the selection. Quick mode reports
basic verification. Optional [post-merge checks](../COMMANDS.md#conversation-merge-checks)
run separately and never authorize publication.

An automatic background merge may be verified more than once for one tree: its
candidate was already checked [before the click](../modules/hosts.md), the
server restarts, or publication waits for the person's local edits and they
click again. `verifyTaskWorkspace` accepts `reuse` for this. The integration
keeps a `verification_receipt` in its private `detail_json`, written only when
the engine itself saw a command pass. An Agent's attestation, a Run's earlier
verification or a patch comparison never creates one.

The receipt's subject is a hash of the requester, Space, workspace generation,
source, base, target ref and commit, exact candidate tree, mounts with their
checkpoint commits, and the Host's identity, platform, daemon and tool
versions. When the Host cannot name the tree there is no subject, so no command
runs: it could not be recorded, and the next round would not know what it left
behind. A merge reads again, at most three times, then stops for the
person with `integration_candidate_unidentified`; the check before the click
fails instead. The receipt expires 30 minutes after its first command. The engine matches the
commands and their configuration by fingerprint and order:

- in the same candidate worktree, the unbroken leading run of passed commands is
  skipped and the rest run. The receipt also names a command that `started`
  without a recorded pass. A merge stays in the worktree only while the receipt
  applies and all commands that ran there passed and are a leading part of the
  current list (`candidateFitsCommands`); otherwise it continues in a clean
  candidate, because their leftovers could mask a failure. So a restart between
  commands resumes in place, and one after a failed command does not. A command
  that was still running is [asked for again](#interrupted-commands) first;
- in a new worktree, only the complete unchanged list is reused, because a
  later command may need what an earlier one built;
- file and git checks always run. In a new worktree a missing `file_exists`
  path after a reuse runs every command again, because a skipped command may
  have built it. No other failure repeats commands that passed.

A target move normally changes the tree, so everything runs again. Recipes do
not declare which paths a command reads, so the engine does not infer that an
unrelated change leaves a result valid. Authority, egress, seal and target
checks are never covered by a receipt.

### Interrupted commands

A Host reporting `verification_command_receipts` runs an automatic merge's
`command_run` through its [command journal](../modules/hosts.md#host-commands-hostshostcommandsts-hostcommandworkerts-daemon-srchostcommandjournalts)
under a `command_id` derived from the attempt, the receipt's subject, the
position and the command. The receipt marks such a `started` command
`answerable`. After a server restart, lost connection or expired wait, the next
round sends the identical frame: the Host joins the running command or returns
its stored result, and never starts it twice. The commands before it stay
passed and only the rest run. This needs the same worktree, the same subject,
an unexpired receipt and the command still next in the list. The Host keeps
these results for 24 hours.

A round without a result is `unanswered`, never a pass or a check failure, and
no Agent starts for it:

| What is known | What the merge does |
|---|---|
| The Host still runs the command, is offline, or has not stored its result yet (`waiting`) | Job deferred 30 s, then asked again; at most `verificationWaits` answers from an online Host |
| The daemon died during the command, the Host is older and the answer was lost, or the receipt no longer applies (`lost`) | Every command runs in a clean candidate; the third such end stops for the person with `integration_verification_interrupted` |
| The command reached its own time limit | Once more in a clean candidate (`verificationTimeouts`); a second time it counts as failed and passes to the Agent |

A command's time limit is not extended by any of this. The passed commands of a
`lost` round are not carried into the new candidate, since recipes do not say
which later command needs what an earlier one built.

Reuse / Dependency Check: the Host command journal, its frame and replay rules,
the verification receipt, candidate replacement and Job deferral are the
existing ones. The additions are one frame type in the journal, one capability
and three counters. No new dependency, table or executor.

Checks before the click write the same receipt on the batch, for the candidate
the merge then takes over. The merge computes the subject again from current
state, so a different person, generation, source, base, target, tree, mount
layout or Host environment, or an expired receipt, answers nothing.
Such a run may only be continued when every command in it passed.
`verification.coverage` holds `commands`, `reused` and `reason`:
`earlier_results_apply`, `remaining_commands_run`,
`earlier_results_do_not_apply` or `no_earlier_results`.

These merges verify with `unattended`. At least one declared command is
required: file and git checks alone answer `not_required`, also when the
commands disappear after the click. The first check that does not pass ends the
round and the rest are reported as skipped, so a broken install is not repeated
by every command. The caller passes the plan it decided on as `approved_plan`;
if the declarations the engine reads differ, it answers `plan_changed` before
any command, file or git check reaches the Host. Every other outcome carries `plan`, a hash of all effective
workspace declarations in order. Immediately before `finish`, inside the
Folder's publication lock, the integration compares it with
`workspaceVerificationPlan`. A difference discards the result and verifies
again, in the same candidate when commands were only appended and in a clean one
otherwise; after three changes in one click the merge stops with
`integration_verification_keeps_changing`. Configuration writes do not take that
lock, so an edit committed while `finish` is already on its way to the Host
applies from the next merge.

## Evaluation contract

For a successful runtime:

- any failed/error deterministic result produces `RunEvaluation.failed` in the
  `validation` layer;
- any skipped or missing declared result produces
  `RunEvaluation.unknown` / `insufficient_evidence`;
- only all-passed declared results, or a run with no declared checks, can
  produce `passed`. "Declared" means the contract would build a check
  (`hasDeclaredVerificationChecks` runs the same parse as
  `buildVerificationDeclarations`): natural-language acceptance criteria
  declare nothing, so a successful Run with only those is not recorded as
  `verification_missing`.

TaskEvaluation bridges carry the verification summary in their checklist and
surface failed/incomplete results as known issues. Read-only routes are
`GET /api/v1/runs/:runId/verification` and its plural alias.

## Verification during development conversations

`workspace.development_verification.request` queues a browser or PostgreSQL
check before the Agent turn ends. Its job runs on the same paired Linux Host
that owns the current Project conversation's root worktree. Only a directly
instructed, write-capable Run for the Host owner can request it. The location
must be enabled on the Host. The server rechecks Project access, grants,
change-set ownership and the latest launch identity before dispatch and
before releasing the result. The Host independently resolves the live
launch's worktree and output path. A reserved job lane allows an Agent to
poll even when the other lanes are all executing Runs.

The Host sends a read-only copy of the current Git tree, including uncommitted
work and excluding ignored new files and known credential paths, into a
single-use container over stdin. The runner uses a prebuilt immutable image
and disposable, bounded filesystems. It receives no Host directory, Docker
socket, runtime credentials, or external network. Browser checks preview the
built web app on internal loopback and capture desktop and mobile PNGs. A
named local fixture can exercise authenticated routes with synthetic data.
PostgreSQL checks use a real PG18/pgvector cluster with the regular migration
and database-cloning fixture. See [Host setup](../modules/hosts.md#development-verification).

The Agent polls `workspace.development_verification.get` in the same launch.
The result distinguishes check failure, cancellation, and environment
unavailability, with the source tree ID and bounded diagnostics. Approved
PNG names resolve under the Run's `RAINVER_OUTPUT_DIR` during the turn and
flow into the ordinary Run output upload when the turn completes. These jobs
are on-demand evidence. Existing Task and merge completion rules still
consume their declared verification results.
