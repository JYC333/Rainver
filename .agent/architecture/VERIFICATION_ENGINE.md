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
  Overflow is an error, never successful partial evidence. On the built-in
  host the daemon wraps them in a bubblewrap namespace with no network; on a
  paired host they run natively with that machine's network access,
  which is what makes verification available there.

A recipe's argv is executed on that host, so a recipe is code rather than data
(B13): on the built-in host inside the Run's namespace, on a paired host
natively under its owner's trust. The engine refuses shell metacharacters, but
that bounds nothing for a `spawn` without a shell — what bounds it is who may
author a recipe, which is Project write access.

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
