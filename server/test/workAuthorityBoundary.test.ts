import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { expect, it } from "vitest";
import { MONITORING_CATEGORIES, WORK_KIND_REGISTRY } from "@rainver/protocol";
import { listTsFiles } from "./support/sourceFiles.js";
import { WORK_SUBJECT_CATEGORIES } from "../src/modules/access/workSubjects.js";

// ADR 0040 anti-bypass check (CI, no database): every recurring kind is registered once in the protocol and has a work
// subject on the server, and the per-kind schedule adapters are reachable only through `scheduleTarget()`, which wraps
// each in the one work decision (`guarded` → `assertWorkDecision`). A new kind, or a module that imports an adapter
// directly (a second, ungated way to pause, resume, reschedule or run a recurring task), fails here.

const srcDir = join(import.meta.dirname, "..", "src");
const targetsDir = join("src", "modules", "monitoringStatus");
const rel = (file: string) => relative(join(import.meta.dirname, ".."), file).split(sep).join("/");

it("registers ownership, trigger, operations and a work subject for every recurring kind", () => {
  expect(Object.keys(WORK_KIND_REGISTRY).sort()).toEqual([...MONITORING_CATEGORIES].sort());
  expect([...WORK_SUBJECT_CATEGORIES].sort()).toEqual([...MONITORING_CATEGORIES].sort());
});

it("reaches schedule adapters only through the gated scheduleTarget()", () => {
  const offenders: string[] = [];
  for (const file of listTsFiles(srcDir)) {
    const path = rel(file);
    if (path === `${targetsDir.split(sep).join("/")}/scheduleTargets.ts`) continue;
    const text = readFileSync(file, "utf8");
    // An adapter export (`…ScheduleTarget`) imported anywhere but the registry is an ungated path.
    for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"([^"]+)"/g)) {
      const names = match[1]!.split(",").map((name) => name.trim().split(/\s+as\s+/)[0]!.replace(/^type\s+/, ""));
      if (!/scheduleTarget[A-Z]\w*\.js$/.test(match[2]!) || /scheduleTarget(Types|Command)\.js$/.test(match[2]!)) continue;
      const adapters = names.filter((name) => /ScheduleTarget$/.test(name));
      if (adapters.length) offenders.push(`${path}: ${adapters.join(", ")}`);
    }
  }
  expect(offenders).toEqual([]);

  const registry = readFileSync(join(srcDir, "modules", "monitoringStatus", "scheduleTargets.ts"), "utf8");
  expect(registry).not.toMatch(/export\s+(const|let)\s+ADAPTERS/);
  expect(registry).toMatch(/return guarded\(category as MonitoringCategory, adapter\);/);
  // The gate decides with the work subject and the turn's person ∩ Agent on prepare and execute (before the domain's
  // own locks, `decideWorkGate`), on address (`assertWorkDecision`) and on creation (`createGate`), with no kind or
  // operation skipping it: the Automation stop-loss pause is a narrower allowance after a refusal, never a bypass.
  const guard = registry.slice(registry.indexOf("function guarded("));
  expect(guard).toMatch(/const decided = await decideWorkGate\(ctx, category, id, "manage"\);/);
  expect(guard).toMatch(/const refuse = await gate\(ctx, id, op, input\);\s*await adapter\.prepare\(/);
  expect(guard).toMatch(/await \(await gate\(ctx, id, op, input\)\)\(\); return adapter\.execute\(/);
  expect(guard).toMatch(/await adapter\.address\(ctx, id\); await assertWorkDecision\(ctx, category, id, "view"\);/);
  expect(guard.match(/createGate\(ctx, input\)/g)?.length).toBe(2);
  expect(guard).not.toMatch(/=== "paused"\) return;/);
  // An Agent's schedule command locks the item's Project before the person and the Run are pinned.
  const control = readFileSync(join(srcDir, "modules", "monitoringStatus", "scheduleControl.ts"), "utf8");
  expect(control).toMatch(/lockBeforeActor: \(db: Queryable, raw: unknown, actor: OperationActor\) => lockTargetProjectBeforeActor\(/);
});

it("routes every schedule control operation, the automation center included, through scheduleTarget()", () => {
  const control = readFileSync(join(srcDir, "modules", "monitoringStatus", "scheduleControl.ts"), "utf8");
  expect(control).not.toMatch(/\bADAPTERS\b/);
  expect(control).toMatch(/scheduleTarget\(/);
  expect(control).toMatch(/workCenterControlRegistration/);
});

it("asks the execute decision where an unattended run starts and before each effect, and records every kind's runs", () => {
  const subjects = readFileSync(join(srcDir, "modules", "access", "workSubjects.ts"), "utf8");
  // The gate is the work decision itself, asked as the work (no person).
  expect(subjects).toMatch(/export async function assertWorkExecutes[\s\S]*?await assertWorkCapability\(db, category, spaceId, id, "execute"\)/);
  expect(subjects).toMatch(/export async function assertWorkCapability[\s\S]*?await workCapabilityRefusal\(db, category, spaceId, id, capability, personUserId\)/);
  // An Automation fire's admission (rerun by `check` before every effect) asks it after its status.
  const automations = readFileSync(join(srcDir, "modules", "automations", "service.ts"), "utf8");
  const prepare = automations.slice(automations.indexOf("async prepareFire("), automations.indexOf("async fire("));
  expect(prepare).toMatch(/AutomationNotActiveError[\s\S]*const gateDb = this\.configurationTransaction;[\s\S]*assertWorkExecutes\(gateDb, "automation"/);
  expect(automations.slice(automations.indexOf("async fire(")).slice(0, 2000)).toMatch(/const check=async\(tx:Queryable\)=>\{\s*const live=await prepare\(tx\);/);
  // Every kind that runs writes run records (verification and failure timing read only those), or is documented as
  // having no runs of its own: a Gmail monitor runs inside its mailbox's sync, reminders are derived.
  const writers: Record<string, string[]> = {
    automation: ["modules/runs/automationRunRecords.ts"],
    gmail_application_update: ["modules/sources/gmail/gmailDigests.ts", "modules/sources/gmail/gmailMailboxSync.ts"],
    gmail_digest: ["modules/sources/gmail/gmailDigests.ts"],
    gmail_mailbox: ["modules/sources/gmail/gmailMailboxSync.ts"],
    project_monitoring: ["modules/projects/monitoring/worker.ts"],
    source_goal: ["modules/sources/goals/worker.ts"],
    source_channel: ["modules/sources/extractionWorker.ts"],
    source_processing_rule: ["modules/sources/postProcessing/repository.ts"],
    daily_capture_report: ["modules/dailyReports/jobHandler.ts", "modules/dailyReports/scheduler.ts"],
    phd_opportunity_search: ["modules/plugins/phdSearchSchedule.ts"],
  };
  for (const [kind, files] of Object.entries(writers)) for (const file of files) {
    const text = readFileSync(join(srcDir, ...file.split("/")), "utf8");
    expect(text, `${kind} in ${file}`).toMatch(/workRun(Started|Finished)|recordWorkRun(Started|Finished)|recordWorkFailure|automationRunStarted|automationNativeRunFinished|automationAgentRunTerminal/);
    expect(text.includes(kind) || kind === "automation" || kind === "gmail_digest" || kind === "source_processing_rule", `${file} names ${kind}`).toBe(true);
  }
});

it("asks the shared work decision (as the work itself) at every kind's real execution, write and notice entry", () => {
  // Each runnable kind's own dequeue/start, its in-flight write and its notice ask `workCapabilityRefusal` /
  // `assertWorkCapability` (`access/workSubjects.ts`) with its own category: a new kind, or an entry that drops the
  // call, fails here. Automation asks `assertWorkExecutes` in its fire admission (checked above).
  const entries: Record<string, { file: string; capability: string; near?: string }[]> = {
    // A topic's write decision is taken inside the one shared commit (`materializeGoalBatch`); the native landing also
    // decides it before its commit (checked in its own test below).
    source_goal: [{ file: "modules/sources/goals/worker.ts", capability: "execute", near: "runSourceGoalTick" }, { file: "modules/sources/goals/materialization.ts", capability: "write", near: "materializeGoalBatch" },
      { file: "modules/sources/goals/nativeSearchResults.ts", capability: "write" }],
    source_channel: [{ file: "modules/sources/extractionWorker.ts", capability: "execute", near: "assertChannelScanAdmitted" }],
    source_processing_rule: [{ file: "modules/sources/postProcessing/service.ts", capability: "execute", near: "executeRule" }],
    gmail_digest: [{ file: "modules/sources/gmail/gmailDigests.ts", capability: "execute" }, { file: "modules/sources/gmail/gmailDigests.ts", capability: "write" }],
    gmail_application_update: [{ file: "modules/sources/gmail/gmailDigests.ts", capability: "execute" }, { file: "modules/sources/gmail/gmailMailboxSync.ts", capability: "execute" }],
    gmail_mailbox: [{ file: "modules/sources/gmail/gmailMailboxSync.ts", capability: "execute" }],
    gmail_monitor: [{ file: "modules/sources/gmail/gmailMailboxSync.ts", capability: "execute" }],
    project_monitoring: [{ file: "modules/projects/monitoring/worker.ts", capability: "execute" }],
    daily_capture_report: [{ file: "modules/dailyReports/jobHandler.ts", capability: "execute" }],
    phd_opportunity_search: [{ file: "modules/plugins/phdSearchSchedule.ts", capability: "execute" }, { file: "modules/plugins/phdSearchSchedule.ts", capability: "write" }],
    phd_reminders: [{ file: "modules/plugins/phdApplicationReminders.ts", capability: "notify" }],
  };
  const call = /(?:workCapabilityRefusal|assertWorkCapability)\(\s*[\w.]+\s*,\s*([^,]+?)\s*,[^;]*?["'](execute|write|notify)["']/g;
  for (const [kind, wanted] of Object.entries(entries)) for (const entry of wanted) {
    const text = readFileSync(join(srcDir, ...entry.file.split("/")), "utf8");
    // The kind named at the call, or (the mailbox's per-rule helper) passed as its `category` by the caller.
    const named = (arg: string) => arg.includes(`'${kind}'`) || arg.includes(`"${kind}"`) || (arg === "category" && new RegExp(`admitted(Rules)?\\([^)]*["']${kind}["']`).test(text));
    const found = [...text.matchAll(call)].some((m) => m[2] === entry.capability && named(m[1]!));
    expect(found, `${kind}: ${entry.capability} in ${entry.file}`).toBe(true);
    if (entry.near) expect(text.includes(entry.near), `${entry.file} has ${entry.near}`).toBe(true);
  }
  expect(Object.keys(entries).sort()).toEqual(MONITORING_CATEGORIES.filter((kind) => kind !== "automation").sort());
  // The gate itself: loads the subject fresh, refuses a missing one, decides as the work (no person), never recursing
  // into a domain that asks the gate again (a basis reads the domain's own checks, never `workCapabilityRefusal`).
  const subjects = readFileSync(join(srcDir, "modules", "access", "workSubjects.ts"), "utf8");
  const gate = subjects.slice(subjects.indexOf("export async function workCapabilityRefusal("), subjects.indexOf("export async function assertWorkCapability("));
  expect(gate).toMatch(/loadWorkSubject\(db, category, spaceId, id, personUserId, readProjectGmailSubject\)/);
  expect(gate).toMatch(/if \(!subject\) return new WorkAuthorityRefusal/);
  expect(gate).toMatch(/decideWorkAuthority\(db, \{ userId: null \}, subject, capability\)/);
  const loaders = subjects.slice(subjects.indexOf("const LOADERS"), subjects.indexOf("export async function loadWorkSubject("));
  expect(loaders).not.toMatch(/workCapabilityRefusal|assertWorkCapability|assertWorkExecutes/);
  for (const file of ["modules/projects/monitoring/budget.ts", "modules/sources/gmail/gmailProjectRules.ts"])
    expect(readFileSync(join(srcDir, ...file.split("/")), "utf8")).not.toMatch(/workCapabilityRefusal|assertWorkCapability/);
});

it("lands every topic batch through the one shared commit, whose write decision is taken under its locks before anything is written", () => {
  const read = (file: string) => readFileSync(join(srcDir, ...file.split("/")), "utf8");
  // Each path that lands collected material (a collection, an Agent search landing later, a history read) goes through
  // `materializeGoalBatch`; none writes Source items itself.
  for (const file of ["modules/sources/goals/worker.ts", "modules/sources/goals/nativeSearchResults.ts", "modules/sources/goals/recovery.ts"]) {
    const text = read(file);
    expect(text, `${file} lands through materializeGoalBatch`).toMatch(/\bmaterializeGoalBatch\(/);
    expect(text, `${file} writes no items itself`).not.toMatch(/CustomSourceMaterializationService|associateGoalItems\(/);
  }
  // The worker asks `execute` as the work at dequeue, before any binding is claimed or executed.
  const worker = read("modules/sources/goals/worker.ts");
  const tick = worker.slice(worker.indexOf("export async function runSourceGoalTick("));
  const execute = tick.search(/workCapabilityRefusal\(db,'source_goal',spaceId,goalId,'execute'\)/);
  expect(execute).toBeGreaterThan(-1);
  expect(execute).toBeLessThan(tick.indexOf("SET lease_token=$2"));
  expect(execute).toBeLessThan(tick.indexOf("executor.execute("));
  // The native landing decides `write` before its commit (so an archive is never read as a revoked Source), and a refusal
  // ends only its own claim's collection, in one transaction, the topic locked before its binding.
  const native = read("modules/sources/goals/nativeSearchResults.ts");
  const precheck = native.search(/workCapabilityRefusal\(db,'source_goal',audit\.space_id,goalId,'write'\)/);
  expect(precheck).toBeGreaterThan(-1);
  expect(precheck).toBeLessThan(native.indexOf("await materializeGoalBatch("));
  expect(precheck).toBeLessThan(native.indexOf("await preflightGoalSource(db,"));
  const refusal = native.slice(native.indexOf("if(error instanceof WorkAuthorityRefusal){"));
  expect(refusal).toMatch(/await withDbTransaction\(db,async tx=>\{\s*await lockGoal\(tx,goalId,'share',audit\.space_id\);\s*if\(token\)await tx\.query\('SELECT id FROM source_goal_bindings WHERE id=\$1 FOR UPDATE'/);
  expect(refusal).toMatch(/UPDATE source_goal_bindings SET status='active',lease_token=NULL,lease_until=NULL,updated_at=now\(\)\s*WHERE id=\$1 AND status='collecting' AND revision IS NOT DISTINCT FROM \$2::int AND lease_token=\$3/);
  // The shared commit: inside its transaction, in canonical lock order, the write decision on `tx` comes after every lock
  // and the lease check, and before the first item, membership or cursor write.
  const commit = read("modules/sources/goals/materialization.ts");
  const body = commit.slice(commit.indexOf("export async function materializeGoalBatch("));
  const at = (pattern: RegExp) => { const index = body.search(pattern); expect(index, String(pattern)).toBeGreaterThan(-1); return index; };
  const order = [
    at(/return await withTransaction\(db,async tx=>\{/),
    at(/await lockProjectAudience\(tx,/),
    at(/await lockActivePerson\(tx,/),
    at(/await lockGoal\(tx,g\.id,'share',g\.space_id\);/),
    at(/FROM source_goal_bindings WHERE id=\$1 AND goal_id=\$2 AND space_id=\$3 FOR UPDATE/),
    at(/await assertLease\(\);/),
    at(/lockSourceConnectionAuthority\(tx,/),
    at(/workCapabilityRefusal\(tx,'source_goal',g\.space_id,g\.id,'write'\);if\(refusedWrite\)throw refusedWrite;/),
    at(/\.materialize\(\{/),
    at(/await associateGoalItems\(tx,/),
    at(/UPDATE source_goal_bindings SET cursor_json=\$3/),
  ];
  expect(order).toEqual([...order].sort((a, b) => a - b));
});
