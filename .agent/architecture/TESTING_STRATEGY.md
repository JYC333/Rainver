# Testing Strategy

How the test suites are organized, what they protect, and the rules that keep
them fast. Commands are in [`../COMMANDS.md`](../COMMANDS.md).

## Scope

Eight Vitest suites, one per package, each run from its package root:

Server no-emit typechecking includes its cross-package Host integration fixtures
under the repository root; the production server build keeps `rootDir: src`.

| Package | Tests | Notes |
|---|---|---|
| `server/` | `test/**/*.test.ts` | Real PostgreSQL for anything durable; shared helpers in `test/support/` |
| `packages/protocol/` | `test/**/*.test.ts` | Schema parsing and frozen registry fixtures |
| `packages/host-daemon/` | `test/**/*.test.ts` | Node tests, including temporary Git and local transport fixtures |
| `packages/agent-cli/` | `test/**/*.test.ts` | Spawns the command as a real child process against a stub control plane |
| `packages/folder-read/` | `test/**/*.test.ts` | Path policy, reads, and git |
| `packages/reader-document/` | `test/**/*.test.ts` | Reader tree normalization and the Markdown converter (pure) |
| `packages/outbound-guard/` | `test/**/*.test.ts` | Outbound block list and fetch guard |
| `apps/web/` | `src/**/*.test.{ts,tsx}` | jsdom by default; pure-logic files opt out |

Regular CI typechecks Protocol source and test files with the package's
`typecheck` script. The production build only compiles source, and Vitest
transpiles the tests without enforcing their type assertions. Regular CI also
typechecks the Host and runs its ACP conformance, cleanup and frame reconnect
tests. The Host release workflow runs the full daemon suite and typecheck.

Regular CI runs `pnpm run test:browser` from Web against its production build
with the locked Playwright Chromium. The PWA fixture serves the real generated
worker and shell, checks offline reopening of a protected deep link, then
requires a fresh identity read and the original route to recover in the same
document. The account fixture drives the built UI and verifies account-scoped
requests, cross-tab draft clearing, refusal of stale tabs, switch races and
sign-out with late session rotation. The Project notifications fixture covers
WeChat preference recovery after an ambiguous save on desktop and mobile,
including the absence of a duplicate write. The shared-streams fixture opens
several tabs against a real HTTP/1.1 server with open streams: a browser's six
connections, hidden tabs, take-over and a stream that goes silent without
closing cannot be shown in jsdom, and Playwright's routed answers use no
connection. APIs are synthetic. The Server's real PostgreSQL browser-account
suite separately exercises the gateway, cookies, concurrent session operations
and stale-account rejection. See COMMANDS for the sign-out and two-build cases.

For presentation changes, use the [UI 2.0 visual acceptance checklist](UI_STYLE_GUIDE.md#5-visual-acceptance-is-not-just-overflow-detection)
alongside the affected automated checks. Report which parent entries, destinations
and interaction states were actually viewed.

Web layout has a separate `pnpm run test:layout` Chromium check against the
built app (`src/__tests__/conversation-layout.browser.mjs`, and
`src/__tests__/reader-layout.browser.mjs` for the shared Reader's typography,
narrow widths, phone drawer and shortcuts, and
`src/__tests__/reader-journeys.browser.mjs` for the Reader's end-to-end
journeys over an in-memory fixture server and its long-document performance
budget, measured under 4× CPU throttling as a low-end proxy; set
`READER_PERF_OUT` to write the measurements, and `READER_INTERACTION_OUT` for
the drag-selection, anchor-placement and highlighting case). It uses Playwright
Core with browser-local API fixtures to protect Room and Agent Work geometry,
clipping ancestors and Streamdown CSS integration; jsdom cannot measure these.
Browser setup and an optional hosted-build target are in COMMANDS. The manual
CI layout step returns test failures as workflow failures when dispatched with
`browser_layouts`. ACP candidate verification runs on the schedule and on
default manual dispatches.

Tests are unit-style (deterministic rules, parsers, state transitions, no
database or network), route-style (status codes, response shapes, validation,
side effects across a public boundary), or workflow-style (a multi-step product
flow asserted on its durable result and audit trail). Pick by what the test
protects, not by which file it happens to exercise.

Real-Postgres file teardown also clears the composed auth runtime and Run
finalization registry before dropping its database. Shared Vitest workers retain
module state; a registered reconciler or auth repository from one file must not
connect to that file's deleted database in a later suite. Production services
and access checks are unchanged by this test-fixture cleanup.

## What To Test

Protect product behavior that must survive refactors:

- API contracts and public response shapes.
- Durable database state: artifacts, proposals, activity records, memories,
  runs, audit records.
- Authorization, space isolation, Project Folder path boundaries, proposal gates.
- Runtime failure behavior and the absence of partial side effects.
- Run output materialization from structured runtime output.

A useful test stays meaningful when the implementation moves behind the same
public behavior. Do not test removed routes, private call chains, mock call
order, implementation-specific module boundaries, vendor internals behind
runtime/provider adapters, or styling from backend tests; do not add
coverage-only tests with no product assertion.

The Room execution-context DB contract test imports only the browser-safe pure
`runtimeChoice` DTO projector from the web package to validate the same four-field
input against the real server boundary. This is a test-only contract probe, with
no React, browser globals, API client or production server-to-web dependency.

## Fixtures And Fakes

Search `server/test/support/` first, then a neighbouring test in the same
domain, before writing setup; promote setup that appears a second time into
`support/` instead of copying it (reuse obligation:
[`REUSE_AND_DEPENDENCY_POLICY.md`](REUSE_AND_DEPENDENCY_POLICY.md) §7).

- Factories create valid minimal objects; ownership fields (`space_id`,
  `created_by_user_id`, `project_folder_id`, actor ids) are visible at the call
  site when the rule under test depends on them.
- Invalid states are explicit in the test body or the factory name.
- A factory creates proposals, memories, artifacts, or approval events only if
  its name says so; assertion helpers never create data.
- Runtime ports are bound to the object, not to its contents
  ([read authority](DATABASE_AND_TRANSACTIONS.md#read-authority-at-server-entry-points)).
  Give a fake database or a wrapper around a connection its own binding with
  `composeDatabaseReadPort`. Compose the final configuration object with
  `runtimeConfig`: a copy (`{ ...config }`) is not composed. `vi.resetModules()`
  splits the module graph, and what one half composed the other half cannot see.
- Cross-space and cross-user variants stay easy to create.

Runtime and provider execution are external boundaries: use deterministic fakes
(fixed `output_text`/`output_json`/errors/`produced_artifact_paths`, fixed model
responses and structured failures), never live providers, CLIs, or sandboxes in
the canonical suite. Workflow tests may fake that boundary but use real services
and database state around it. Runtime adapter behavior and model provider
behavior stay separate, in tests as in production.

Host daemon tests work on real Git repositories. That package's global setup
(`packages/host-daemon/test/support/isolateGit.ts`) gives the run an environment
apart from the machine's: no inherited `GIT_*` variable, its own HOME and
repository template, and ceilings that hide a repository around the temporary
directory. There, Git that inherits this environment finds only the fixtures'
repositories, even when a Git hook starts the run, and the machine's signing,
hooks and template do not change its results. Each test file then gets a home and
environment of its own (`isolatedMachine.ts`), which keeps these Git settings.
Nothing else is covered: a child
given an environment built from scratch and the `test/*.acceptance.mjs` scripts
inherit none of this, and Git started in the checkout still finds the checkout.
The daemon's lookup of a workspace's repository is such a child: when the
temporary directory is inside a repository, plain test directories count as that
repository, and Runs that may write in them take turns. A test that needs two
such Runs at once, or leaves one holding its workspace, puts its Runs in
different repositories (`git init`); outside a repository it passes without that.
Do not isolate again in a test; a case about one of these settings sets it
itself. The run refuses a temporary directory whose real path contains the
path-list separator (`:`), and a killed run can leave its `rainver-host-tests-*`
directory there.

## Shared PostgreSQL

Durable behavior is tested against real PostgreSQL, never a fake database: a
fake validates SQL shape while missing constraints, transactions, locks, JSON
queries, triggers, and cross-table invariants. Database fakes are allowed only
in narrowly scoped unit tests whose stated purpose is SQL/parameter shape or a
pure adapter boundary.

**One container, one database per file.** Global setup
(`server/test/setupOfficialPlugins.ts`) starts one `pgvector/pgvector:pg18`
Testcontainers instance and applies the baseline once to a template database
named by the migrations' content hash. A test file declares
`const db = useTestDatabase(__filename)` (`test/support/testDatabase.ts`) at
module scope and gets its own clone of that template as `db.pool`, dropped in
`afterAll`. When the container is unreachable the fixture reports every test in
the file as skipped, never passed; hooks that use the pool still guard with
`if (!db.available) return;`, since a hook cannot be skipped. CI sets
`REQUIRE_TEST_POSTGRES=true`, which fails the run in global setup instead of
skipping. Do not start a
second container or create ad-hoc databases. A clone already carries the
baseline, so never call `migrate()` on it; tests of the migration runner,
plugin migrations, or a hand-authored schema pass `{ empty: true }` and
migrate themselves. Such a test checks data at the migration stage it targets,
then applies the remaining real migrations before calling current repositories
or services: production code runs only on the head schema and carries no
compatibility for intermediate stages (`reusableAgentMigrationDb.test.ts`).

**Unavailable is narrow.** Only an unreachable container or a connection
error (`isTestPostgresUnavailableError`) makes `db.available` false; the
fixture rethrows migration, schema, seed, and service construction errors so
they fail the suite.

**Seed with the shared fixtures.** `test/support/domainSeeds.ts` holds the
rows most Project-domain files need (`seedSpaceOwnerProject`,
`seedAgentWithVersion`); inline the same INSERTs in a new file only when the
fixture's options cannot express the difference, and promote a seed that
appears in a third file. A file that inserts `projects` rows directly must
call `seedMainlineRoomsForAllProjects(pool)` afterwards: every Project is
created with its mainline Room (ADR 0018 decision 4), and a fixture without
one builds a shape production cannot produce, which reads that assume the
mainline exists then report as a broken invariant.

**Clearing rows between tests.** Use `resetTables(pool, tables, { cascade })`
from `test/support/resetTables.ts`, never `TRUNCATE`. `cascade: true` follows
foreign keys exactly as `TRUNCATE ... CASCADE` would, so the call site still
names the tables it cares about; the implementation deletes only from tables
that ever held rows, in one round trip with FK triggers off. Sequences are not
reset; tests must not depend on sequence values.

**Container settings.** The container is test-only: tmpfs, `fsync=off`,
`synchronous_commit=off`, `full_page_writes=off`, `autovacuum=off`, `jit=off`,
`wal_level=minimal`, a one-hour checkpoint horizon, `max_locks_per_transaction=512`
(applying the baseline in one transaction takes thousands of lock slots, and the
default 64 runs the shared lock table out when migration-chain tests overlap),
and the PostgreSQL 18 tmpfs mount at `/var/lib/postgresql`. Local runs of every
worktree reuse one container. A template is named by its migration fingerprint, so
worktrees on different baselines keep separate templates in it, and setup drops a
template no run used for a day (`test/support/templateDatabases.ts`). Roles are
cluster-wide: a test gives each one it creates a unique name. `TESTCONTAINERS_REUSE_ENABLE=false` disables reuse and tears down on exit. Per-file databases are always recreated, and setup
reclaims databases left by runs killed before teardown once they are older than
two hours (younger ones may belong to a concurrent run).

**Rules the hygiene test enforces.** A real-Postgres file declares its
database with `useTestDatabase`, never its own container or `Pool`; a file
mocks `src/db/pool.js` — or anything, see Runtime — only if it is already on
the hygiene test's list, which must only shrink; a module's barrel (`../src/modules/<x>/index.js`) is imported
only for its `xModule` object — everything else comes from its own file; and a
family that already has a `*Group.test.ts` takes new small tests there rather
than in a new file. Each hygiene exemption must name a file in the rule's
scan set. Test data keys on UUIDs: `resetTables` does not reset
sequences, so nothing may depend on a sequence value.

## Test Support Index

`server/test/support/` is the one place for test infrastructure. Search it
before writing setup.

| File | Provides |
|---|---|
| `testDatabase` | `useTestDatabase(import.meta.filename)` — the file's real-Postgres database |
| `sharedPostgres` | The shared container handle behind it; not called from tests directly |
| `resetTables` | `resetTables(pool, tables, { cascade })` between tests |
| `runtimeConfig` | `runtimeConfig(config)` composes the runtime ports for direct service calls with no HTTP app or worker entry |
| `fakePool` | `fakeDbPool(fake)` — a fake database in the place of a mocked `getDbPool()`, bound as the app shell expects |
| `moduleServer` | `buildModuleServer(config, [xModule])` — the app shell with only the modules under test |
| `domainSeeds` | Space/owner/project (with its mainline Room), member, agent + version, run, server host; `seedMainlineRoomsForAllProjects` for files that insert Projects directly |
| `researchSeeds` | arXiv source chain, relevant corpus item, research Operation, screening gate, question Thread |
| `customSourceWorld` | The Custom Source connector/provider/mapping world and its Space policy row |
| `customSourceFixtures` | Runner settings, policy envelopes, listing-page HTML for Custom Source unit tests |
| `knowledgeFixtures` | Knowledge items and note collections |
| `memoryFixtures` | Memory entries |
| `researchWorkflow` | `insertResearchWorkflowFixture` |
| `routeFakes` | Fake auth repository, retrieval settings row for route tests |
| `sourceRetrievalTestSql` | SQL router shared by the fake-db source tests |
| `retrievalEval`, `usageAttribution` | Domain fixtures for retrieval evaluation and usage attribution |
| `contextTraceRoom`, `contextBenchmarkCases` | Fresh Room with an in-process ACP host and authorized trace reads, plus synthetic Note evidence cases for the [Context benchmark](../modules/runtime-context.md#automatic-note-benchmark) |
| `mockUpstream`, `piAiHttp` | Provider HTTP fakes (proxy upstream, Pi SSE wire) |
| `sourceFiles` | `listTsFiles` for meta-tests that scan the source tree |
| `executionRecord` | Records what each test file runs when `TEST_EXECUTION_RECORD` is set ([below](#choosing-the-server-tests-of-a-change)) |
| `planReuse` | Loaded for every database test except the load test: names repeated statements and has PostgreSQL plan each once per connection; planning took most of the database time |
| `sqlCapture` | Records executed SQL when `SQL_CAPTURE_DIR` is set (see COMMANDS.md) |
| `agentAttentionSeeds` | `seedAttentionRun` — a real Agent Run/Attempt on the canonical Agent/Profile fixture |
| `baselineSql` | Reads `0000_baseline.sql` with normalized identifiers for schema-decision assertions |
| `briefingFixture`, `briefingQualityCorpus` | Project briefing world (team Space, writer/viewer, consenting Source, Agent) and a synthetic briefing-quality corpus |
| `briefingWorkerHarness`, `briefingWorkerProcess`, `briefingWorkerProtocol` | A real jobs-worker OS process from the built server with a synthetic Host, for restart/stop tests; `await buildServerDist()` builds `dist` once per run |
| `syntheticAcpHost` | `SyntheticAcpHost` — an in-process daemon on a `HostConnectionRegistry` that speaks the launch/stdin/complete frames and a minimal ACP agent, records every `launch` frame and `session/prompt` it receives, and answers or fails each turn as the test says (an answer may make the Run's own tool calls with the token its launch frame carried) |
| `mixedLoad`, `mixedLoadWorld` | Background Agents, remote Run callbacks and browser tabs against the real app over TCP, a real Host WebSocket and the production Job lanes, with synthetic models; reports latency, errors, pool and transaction figures, the work that really took place and what was lost or done twice ([COMMANDS](../COMMANDS.md)) |
| `machineTurn` | The machine-wide lock behind `useTestDatabase(…, { wholeMachine: true })`: a load test keeps other database test files out while it runs |
| `mainPool` | `holdMainPool(pool, { roomFor })` takes every connection of the main pool as saturation does, `critical` included, and gives back what it took when it fails part-way. A test that takes 20 plain connections waits for ever: ordinary work gets 16 |
| `promptProvenance` | `joinedInvocation(pool, host, runId)` — matches one Run's canonical current input, persisted Delivery and Invocation Snapshot, and the ACP prompt the synthetic Host received |
| `testPartition` | `partitionTests(part, parts, routes)` — deals one long `<name>.suite.ts` across `<name>.N.test.ts` entry files |
| `builtinSkillFixture` | The sample built-in Skill package (test data only) |
| `lockWait` | Waits until a backend in the file's own database is blocked on a lock; `startRacing` starts the racing call with its rejection handled at once; `rollBackAndRelease` ends a holder, destroying it if `ROLLBACK` fails. For race tests |
| `webDist` | `await requireCurrentWebDist()` — first line of a browser case that serves `apps/web/dist` through `vite preview`; refuses a missing build, or one whose `dist/build-inputs.json` (content hashes the web build records, `apps/web/buildInputs.ts`) no longer matches the checkout, before a browser starts (build web first; it never builds; never compares mtimes) |
| `signInProxy` | `startSignInProxy(upstreamPort, port)` — a local sign-in proxy that requires its cookie on every path, with 302 or 403 refusals, session expiry and network loss |
| `modernIteration` | `ModernIterationService` — Inquiry iteration service sending the complete current command |
| `monitoringFixture` | Real-Postgres Project monitoring world (`ProjectMonitoringService` over an arXiv source chain) |
| `outboundGuard` | Outbound guard settings that admit loopback/`.test` upstreams in tests |
| `readingMaterial` | `retainReaderBody` — a retained Sources Reader document |

## Route Tests Build Only Their Module

Route tests build the app with `buildModuleServer(config, [xModule, ...])` from
`server/test/support/moduleServer.ts`, listing the modules whose routes they
exercise. It composes the real app shell (`src/gateway/appShell.ts`: body
handling, error envelope, request-id headers, unknown-API catch-all), so status
codes and envelopes match production; routes from unlisted modules answer 404.
Requests go through `app.inject()`, so setup rows must be committed before the
request and re-queried after it.

`buildServer` loads every module — several seconds of import per file — and is
reserved for tests about the gateway or the registry as a whole: gateway
conventions, health, registry ownership, and modules whose `onReady` validates
cross-module registrations (automation targets).

## Runtime

Vitest 4 with `experimental.fsModuleCache` on, cached per package under
`node_modules/.vitest-cache`; the first run after a dependency change
repopulates it.

**Server projects split by setup needs and `vi.mock`.** Module evaluation is the largest
cost of the server suite: every file that imports a service pulls in most of
the module graph (~1.3s). `server/vitest.config.ts` therefore runs files
without `vi.mock()` in a `shared` project with `isolate: false` — one module
graph per worker, evaluated once — and files that `vi.mock()` in an `isolated`
project, because a mock stays registered for every file that follows in its
worker. A conservative, reviewed pure-file list gets the same isolation split
(`pure` / `pure-isolated`) without global setup or SQL capture. Remaining files
retain `shared` / `isolated` integration setup; a filename containing `Db` is
not the classifier. Unreviewed files keep integration preparation. Config
regression checks compare all project assignments with the complete on-disk
file set and require exactly one assignment and unchanged mock isolation. They
also reject stale paths in the reviewed pure-file list.
The hygiene test freezes the mocking list so it only shrinks.

`test/setupIntegration.ts` shares one coordinator-owned setup and root-provided
Postgres context between the two integration projects, including when CI disables
container reuse. Its dynamic import keeps Testcontainers, migrations and plugin
builds outside pure runs. Both integration projects release their reference at
teardown; the last release runs the existing global cleanup. Explicit browser
configs opt back into integration setup and SQL capture after replacing projects.

Reuse / Dependency Check: extends Vitest projects and provided context plus the
existing shared-Postgres setup; Vitest remains the external runner. No new
runner or container manager. A small coordinator reference count prevents two
integration projects from starting two containers when reuse is disabled.

**Load tests run last and alone.** A test that keeps the CPU, the database and
the pool busy on purpose starves the tests beside it, and their work distorts
what it judges. Such files are listed in `loadFiles` (`server/vitest.config.ts`)
and form the `load` project: one worker, after every other project
(`sequence.groupOrder`). No unfiltered run leaves them out; `test:functional` and
`test:load` split the same set, and the hygiene test keeps both statements true.

Separate runs on one machine see each other through a lock file in the
temporary directory (`support/machineTurn.ts`): every file that uses
`useTestDatabase` holds it shared, a `wholeMachine` file exclusively. A waiting
load test holds nobody up; after 180 seconds it runs beside the others with a
`NOT ISOLATED` warning and the same assertions. Only its share of "try again"
answers depends on the machine. If that alone exceeds its limit while the
process did not get the CPU it asked for (`starved`), the scenario is repeated
once and then fails, naming the cause.

This covers database test files of checkouts that have this lock. It does not
cover web, protocol and Host suites, builds, browsers, running instances, a
checkout without the lock, a sandbox with its own temporary directory, or macOS
(no `flock`). Functional tests can still be slowed by those.

Reuse / Dependency Check: Vitest projects and `groupOrder`, and the `flock` the
plugin build already uses. A PostgreSQL advisory lock was tried and dropped:
checkouts with different migrations use different containers.

Sharing a worker means module-level state outlives a file. Three rules follow,
all enforced by the hygiene test: a file that sets a `__set*ForTests` seam
resets it (`null`) in `afterEach`/`afterAll`; a file that fakes timers restores
them in `afterEach`; and `useTestDatabase` closes the `getDbPool` pool for its
database in teardown (`closeDbPool`), because `DROP DATABASE` waits on any
connection a service opened. A failure that appears only in the full run and
not when the file runs alone is a leak of this kind in whichever file ran
before it in that worker.

The web suite runs at full parallelism and starts a jsdom environment per file.
Test files that touch no DOM declare `// @vitest-environment node` on their
first line; `src/test/setup.ts` awaits `setupDom.ts` only where a DOM exists.
Node files do not import Testing Library, React or jest-dom through setup.
`setupDom.ts` retains DOM shims, React cleanup and localStorage cleanup.
`asyncUtilTimeout` is 15s so `findBy*` waits out a lazy
chunk that is still transforming under load.

Two Vitest 4 behaviors to write for: a `vi.fn()` used as a class needs a
`function` implementation (arrow functions are not constructible), and
`vi.spyOn` on an already-spied method reuses that spy with its call log, so
files that spy on the same method in several tests restore mocks in
`afterEach`.

## Time Budgets Are Advisory

Pure performance measurements warn; they never determine whether a completed
run passes. Functional assertions, collection errors and infrastructure errors
still fail. Do not catch arbitrary errors and relabel them as performance warnings.

1. Server/web `experimental.importDurations` uses `failOnDanger: false` and
   `print: "on-warn"`: slow imports remain visible, including danger imports.
2. `tools/vitest/budgetReporter.mjs` prints individual file-import and test
   exceedances, whole-suite total exceedances and the ten slowest files.
   Thresholds remain in `server/test/perf-budget.json` and
   `apps/web/src/test/perf-budget.json`. Totals are per-file sums, not wall clock;
   partial runs do not check totals. Exceedances produce warnings without changing
   the exit status. Invalid configuration or reporter errors still fail.
3. Reader browser timings and test-only elapsed-time checks warn on threshold
   exceedance. Reader memory/DOM checks, query-count invariants, and assertions
   that production safety deadlines reject/abort still fail normally.
4. `testHygiene.test.ts` still enforces fixture/runtime hygiene, including
   real-time sleeps and bare `userEvent.setup()`, with per-file exemptions.

### Execution deadlines are not completed performance measurements

All eight packages set `testTimeout: 0` and `hookTimeout: 0`. The explicit
server browser configs inherit those values. Per-test/hook runtime
arguments and the baseline-schema override have been removed; the Node browser
case's explicit whole-test runtime limit is removed too. No test is failed merely
for taking longer than a runtime budget.

The existing reporter also uses Vitest's `onTestCaseResult` and
`onTestModuleEnd` hooks to warn when a test or a file's tests and hooks took more
than 5s. Packages without committed aggregate budgets use this same reporter for
these warnings only. Server/web retain their existing end-of-run budgets.
Worker events can be buffered, so warnings use Vitest's completed measurements
rather than promising an exact mid-test alarm. An unfinished test/hook cannot
produce its completed measurement warning; lack of a warning is not evidence of
completion.

**A run that stops moving is ended, a slow one is not.** The same reporter
restarts one 15-minute clock whenever any test, hook or file of the run starts
or finishes. When it runs out, everything still open waits for something that
never comes. The reporter prints `STALLED` with those files and the test or hook
each is at, and ends their workers. Vitest reports the files as failed and goes
on with the files that are left, load tests included; the run exits nonzero. A
second stall with no worker left ends the run as incomplete. The clock is off
under `--inspect`. It is no budget: a single test or hook may take up to that
long, and more while others still move.

A test that stops an operation half-way waits for the pause and the operation
together (`await Promise.race([reached, operation])`), so an operation that
fails before the pause fails the test at once.

Testing Library's 15s DOM waits, Playwright observations, `expect.poll`,
`vi.waitFor` / `vi.waitUntil` and fixture waits for an expected state retain their
assertion timeouts: an observation that never appears is a real unmet condition.
Production API, network, DB and execution safety deadlines are unchanged.

CI retains its outer job deadlines (45 minutes for `verify` and for each of the
three `server tests` shards). To stop a stuck local run sooner than the stall
clock does, use the terminal tool's session cancellation or Ctrl-C; do not add an
inner hard failure to compensate. Report a cancelled run as **incomplete**, separately from assertion failures and completed
passes. The reporter labels a runner-reported interruption incomplete; abrupt
process termination may prevent any final reporter output. Inspect the terminal
exit/signal and unfinished work, never interpret absent errors or partial passed
cases as a passing run. No catch may turn cancellation into success.

The reporter cancellation fixture uses a separate POSIX process group and
terminates its remaining forks after the intentional coordinator cancellation.
Its Linux regression checks that the reported worker is no longer live. This
covers that fixture, not arbitrary descendant cleanup after an operator kills a
whole suite. Windows retains the existing coordinator-only cancellation check.
The private deep-reading recovery case observes its rerun's durable terminal
status while waiting for a prompt. A failed/cancelled/orphaned Run fails that
business assertion and reaches existing worker teardown; it cannot hold the
fixture forever waiting for a prompt that will never arrive. This uses the
existing state-observation helper, not a whole-test runtime deadline.

Reporter regression checks: `node --test tools/vitest/budgetReporter.test.mjs`
from the repository root (requires the server's installed Vitest dependency).
They exercise budget/import warnings, a failing assertion and a stalled test in real Vitest
subprocesses, plus deterministic threshold details and browser timing warnings. They also load
all eight package configs and every discovered server browser config to protect unlimited
test/hook runtime and budget reporter registration.

Wall clock has two floors: total work divided by workers, and the slowest
single file, whose tests run one after another. The server config caps workers
at 16, and `tools/vitest/workerBudget.mjs` lowers that to what free memory has room for, so
runs of several checkouts on one machine do not exhaust it together. It also passes
`--maxWorkers` on to the server's projects, which Vitest does not, and marks test
processes as the first to end when memory runs out. Past 16, every worker
contends for one PostgreSQL container and the forked worker processes, per-file
time more than doubles and the run gets slower, not faster. A file that becomes
the long pole is split rather than tolerated: its body moves unchanged into
`<name>.suite.ts` as `define…Suite(filename, partition)`, and `<name>.1.test.ts`
… `<name>.N.test.ts` each register one part with
`partitionTests(i, N)` (`test/support/testPartition.ts`) against their own
database. Tests are dealt round-robin in registration order; a `describe` too
small to appear in every part is routed to explicit parts. Run all parts by the
shared prefix (`vitest run test/roomsDb`). A suite file must not `vi.mock`, since
the config decides isolation from the entry files.

## Choosing The Server Tests Of A Change

Nearly every server test imports nearly every module, so imports do not say what
a change can break. The affected check, [at a merge](../COMMANDS.md#conversation-merge-checks)
or [in one's own checkout](../COMMANDS.md#affected-tests-of-your-own-checkout), goes by
what each test file ran the last time it passed.

- **Recording** (`server/test/support/executionRecord.ts`, only with
  `TEST_EXECUTION_RECORD`): the functions a file's tests ran, by source file,
  from V8's own call counts; the repository files it read or listed; and the
  programs it started. A failed file keeps its earlier record.
- **Choosing** (`tools/vitest/executedTests.mjs`): a changed function selects the
  test files that ran it. A changed constant, schema, SQL fragment or
  registration, which no test calls, is followed by name to the functions that
  mention it, through other modules. A migration selects what mentions its
  tables. A changed test or helper selects itself and its importers. A test
  without a record is always selected. Types, comments and layout select nothing.
- **Limits**: a child process is not recorded, so a test that starts the built
  server is selected by every server change. State that one module registers in
  another while loading is followed only by name. What a module computes once and
  keeps is recorded for the first file of a worker that needs it (0.4% of the
  calls, measured against a module graph per file). Records age until a test runs
  again. The full run after the merge, before a push or per batch of commits covers
  what this misses; it is not optional where the affected check is used.

Reuse / Dependency Check: Vitest `--changed` was measured and selects 98% of the
suite's time. `testpick` (npm) does the same by file, but is an unproven 0.1
release without upkeep; Datadog's Test Impact Analysis is a hosted service. This
uses V8 through `node:inspector`, and Vitest's own Vite to compare code.

## Imports Between Modules

[Run the import check](../COMMANDS.md#server-import-check) for backend dependency
changes. `server/test/importRing.test.ts` compares the working tree to a Git
commit. The target itself records existing direction exceptions; cycles have
none. A missing Git base fails the check.

- Parse relative runtime imports in `server/src/**/*.ts`, including re-exports
  and literal dynamic imports. Explicit type-only dependencies are erased.
  Computed imports fail except for the official plugin loader's external URL.
- Compare the directed file edges in strongly connected components, including
  self-imports. Any newly cyclic edge fails, even if a larger cycle shrank,
  or both modules were already connected.
  Diagnostics show a path back to the importing file.
- Independently reject new imports from kernel to product (kinds in
  [MODULES](MODULES.md)), from `db/` or `config.ts` to modules, from a module
  to `index.ts`, `server.ts`, `gateway/routeRegistry.ts` or the top-level
  `composition/` directory at the source root,
  and from peers into a module's `internal/`, `routes.ts` or `*Routes.ts`.
  [B33](../BOUNDARIES.md#module--plugin-boundaries) also requires review of
  the public service boundary. A file name alone cannot establish it.
- Require zero cyclic edges in the whole graph, including `server/src/db/schema/`,
  whatever the base contains. The Git baseline still guards every file edge and
  dependency direction. A removed edge leaves the target graph when the change lands.

## Product Rules Tests Protect

- `/api/v1/proposals` is the only product API for proposal review and
  application; acceptance is explicit, proposals are never auto-applied.
- Runs stay auditable through durable state and activity/output records;
  `output_text` alone never creates a proposal; structured output creates
  artifacts and proposals only through current materialization rules.
- Auth required; cross-space denied as 404, not 403; same-space private content
  denied to non-owners as 404; owner allowed.
- A failed mutation leaves the database unchanged; a failed consolidation
  creates no proposals.
- Secrets never appear in API responses; path traversal is blocked.
- Intentional cross-space exceptions are preserved: personal memory egress
  approval, `/me` routes, personal-memory-grants; targeted publications remain
  snapshot-only transfer.

Name security tests after the invariant they protect, e.g.
`it("hides private task subresources from non-owners")` or
`it("returns 404 for a run in another space")` — never after the bug's history
(`"gap S1 fixed"`, `"regression after audit"`).

## Flake Attribution

Failures rotating across files may indicate contention; this alone does not
rule out a regression. Re-run only the failing file first. If baseline comparison
is needed, use an isolated checkout and preserve the current uncommitted work;
do not automatically stash or reset it. A file that passes alone but times out
under full fan-out needs concurrency and timing investigation before attribution.
Four patterns have produced such flakes here: assuming the order in which
concurrent fakes are reached; attaching a
rejection handler one event-loop turn after the commit that triggers the
rejection (Vitest 4 counts that as an unhandled error); querying a
server-wide catalog view such as `pg_locks` or `pg_stat_activity` without
limiting it to the file's own database, which reaches into other files sharing
the container; and acting on a web page after its first render but before its
start-up loads have run, which a later reset then undoes — wait for the request
or the loaded element, not only for the first visible text.

Every real-Postgres file clones the migrated baseline. Do not load a
hand-written subset schema: a test that seeds rows the real constraints
refuse must fail for a real reason. Request `{ empty: true }` only to test the
migration runner or a plugin's own migrations.

Sources execution foundation separates deterministic transport/contract tests,
real-PG account/endpoint admission and HTTP-fixture tests, and an explicit OS
smoke (`SOURCE_EXECUTION_OS_SMOKE=1`) in the Host package. The latter is skipped
in the canonical suite and requires bubblewrap plus user-systemd or delegated cgroup v2; only an explicit successful smoke verifies namespace/resource behavior.
Reproduction commands are in COMMANDS. Engine benchmark/queue-restart fixtures
run in temporary directories through `tools/source-engine`, not a second
scheduler, test database or product data path.

Dual-review Sources regressions additionally use the actual serial Host adapter
with real HTTP and two separate daemon worker processes. The checkpoint is
outside the code namespace; this is distinct from the framework-only benchmark.
`tools/source-engine/direct-smoke.mjs` tests a delegated private cgroup subtree
while making the user bus unavailable. Default tests never depend on that OS
infrastructure. Broker-to-registry cancellation and cached-output reauthorization
use real-PG fixtures around the transport boundary.

## Workspace dependency preparation

Server and Host daemon `verify` prepare their dependencies once, then invoke
TypeScript and Vitest directly. Independent `typecheck` / `test` retain their
preparation hooks. The five dependency libraries keep their existing build
scripts and use TypeScript's incremental `-p` compilation, with metadata under
`dist/.tsbuildinfo`; CI's explicit builds populate the same metadata. A warm
preparation invokes compilers for content validation but emits no unchanged
outputs. This is not a promise of zero compiler processes.

`tools/typescript/prepareIncremental.mjs` handles two gaps in compiler metadata:
a changed lock hash, and a missing expected JS/declaration output, discard only
that library's build info. `tsc -p` then checks source and compiler options by
content, including new files and edits with preserved mtimes. Do not replace it
with an mtime-only `tsc -b` up-to-date check: it can miss deleted outputs. The
helper is confined to the five libraries' existing `src/**/*.ts` → `dist`
layout; new output kinds require extending the owning build deliberately.

Reuse / Dependency Check: reuses the existing package build/preparation hooks,
pnpm dependency selection and installed TypeScript incremental compiler. The
compiler owns source/config invalidation; the small prebuild repair checks lock
identity and missing outputs only. No custom source cache, build graph or runner
is introduced.

Compiler-preparation regression: `node --test tools/typescript/prepareIncremental.test.mjs`
uses temporary libraries to verify warm no-emit, preserved-mtime source/config
and lock changes, new source files and missing JS/declaration repair.

## Development runner fixtures

A paired development-verification Host can run one server test file in its
own disposable PG18/pgvector cluster. The regular Vitest setup selects this
fixture only when the runner supplies its job nonce and the fixed loopback
server proves the same nonce and required version and extension. The usual
Testcontainers path remains the default for local and CI runs. Migration,
template and clone code is shared. Use `postgresFixtureCommand` for PostgreSQL
CLI integration tests that must work in either environment. The managed runner
requires at least one passing test and evidence that real PostgreSQL setup ran.

Browser fixtures under `apps/web/src/__tests__/*.browser.mjs` can use
`CHROMIUM_EXECUTABLE` for the provisioned browser and
`RAINVER_VERIFICATION_OUTPUT_DIR` for PNG evidence. Provide synthetic API
fixtures for authenticated pages. The default browser profile can capture an
application path with no custom fixture. Keep evidence to four PNGs, up to
2 MiB per file.
