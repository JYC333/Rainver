import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative } from "node:path";

/**
 * Advisory time budgets for a Vitest run. Measurements and the ten slowest
 * files remain visible on every run; exceeding a budget never changes the
 * result. Test assertions, collection errors and reporter errors still fail.
 * Totals are per-file sums, not wall clock, and vary with machine load.
 *
 * It also ends tests that wait for ever. Tests have no runtime limit, so one
 * that waits for something that never comes holds its worker, and the run, open.
 * When nothing in the whole run has started or finished for `stallMs`, the
 * tests still open are named and their workers ended. Vitest reports those
 * files as failed and goes on with the files that are left.
 */
export default class BudgetReporter {
  constructor(options = {}) {
    this.stallMs = options.stallMs ?? STALL_MS;
    /**
     * What each started file is at: its test or hook, or null between them.
     * Vitest's 100 ms event throttle can hold back a file's last start until its
     * next event, so a stalled file can stand at null: then only it is named.
     */
    this.open = new Map();
    this.budgetPath = options.budgetPath;
    this.budget = this.budgetPath ? JSON.parse(readFileSync(this.budgetPath, "utf8")) : null;
  }

  onInit(vitest) {
    // Somebody stepping through a test is not a stall.
    if (vitest?.config?.inspector?.enabled) this.stallMs = 0;
  }

  onTestRunStart() {
    this.open.clear();
    this.progress();
  }

  onTestModuleStart(module) {
    this.at(module, null);
  }

  onTestCaseReady(test) {
    this.at(test.module, test.fullName);
  }

  onHookStart({ name, entity }) {
    this.at(entity.type === "module" ? entity : entity.module, `${name}${entity.type === "module" ? "" : ` of ${entity.fullName}`}`);
  }

  onHookEnd({ entity }) {
    // A test's own hook ended: the test is still open.
    this.at(entity.type === "module" ? entity : entity.module, entity.type === "test" ? entity.fullName : null);
  }

  at(module, doing) {
    this.open.set(module.moduleId, doing);
    this.progress();
  }

  /** Something started or finished: the whole time starts again. */
  progress() {
    clearTimeout(this.stall);
    if (this.stallMs) this.stall = setTimeout(() => this.endStalled(), this.stallMs).unref();
  }

  endStalled() {
    const workers = testWorkers();
    process.exitCode = 1;
    process.stderr.write([
      `STALLED: nothing started or finished for ${fmt(this.stallMs)}. Still open:`,
      ...[...this.open].map(([file, doing]) => `    - ${relative(process.cwd(), file)}${doing ? ` > ${doing}` : " (its worker reported no open test)"}`),
      workers.length ? "  Ending their workers; the run goes on with the files that are left." : "INCOMPLETE: no test worker is left to end; the run is ended.",
    ].join("\n") + "\n");
    if (!workers.length) process.exit(1);
    this.open.clear();
    for (const pid of workers) {
      try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    this.progress();
  }

  onTestCaseResult(test) {
    this.at(test.module, null);
    // Worker events can be buffered. Use Vitest's completed measurement instead
    // of treating reporter event arrival times as the test's runtime.
    const duration = test.diagnostic()?.duration ?? 0;
    if (duration > 5_000) {
      process.stderr.write(`WARNING: test ${test.fullName} completed in ${fmt(duration)} (5s runtime budget; advisory)\n`);
    }
  }

  onTestModuleEnd(module) {
    this.open.delete(module.moduleId);
    this.progress();
    const duration = module.diagnostic().duration;
    if (duration > 5_000) {
      process.stderr.write(`WARNING: ${relative(process.cwd(), module.moduleId)} tests and hooks took ${fmt(duration)} (5s runtime budget; advisory)\n`);
    }
  }

  onTestRunEnd(testModules = [], _errors, reason) {
    clearTimeout(this.stall);
    if (reason === "interrupted") {
      process.stderr.write("INCOMPLETE: test run interrupted; unfinished work is not a pass.\n");
    }
    if (!this.budget) return;
    const budget = this.budget;
    const rows = testModules.map((module) => {
      const diagnostic = module.diagnostic();
      const tests = [...module.children.allTests()].map((test) => ({
        name: test.fullName,
        ms: test.diagnostic()?.duration ?? 0,
      }));
      return {
        file: relative(process.cwd(), module.moduleId),
        importMs: diagnostic.collectDuration ?? 0,
        testMs: tests.reduce((sum, test) => sum + test.ms, 0),
        tests,
      };
    });
    if (rows.length === 0) return;

    const totals = {
      importMs: Math.round(rows.reduce((sum, row) => sum + row.importMs, 0)),
      testMs: Math.round(rows.reduce((sum, row) => sum + row.testMs, 0)),
    };
    const violations = [];
    for (const row of rows) {
      if (row.importMs > budget.maxFileImportMs) {
        violations.push(`${row.file}: module import took ${fmt(row.importMs)} (limit ${fmt(budget.maxFileImportMs)})`);
      }
      for (const test of row.tests) {
        if (test.ms > budget.maxTestMs) {
          violations.push(`${row.file} > ${test.name}: ${fmt(test.ms)} (limit ${fmt(budget.maxTestMs)})`);
        }
      }
    }
    // Totals only make sense for the whole suite; a filtered run is not one.
    const wholeSuite = rows.length >= budget.baseline.files * 0.9;
    if (wholeSuite) {
      for (const key of ["importMs", "testMs"]) {
        const limit = budget.baseline[key] * budget.tolerance;
        if (totals[key] > limit) {
          violations.push(`suite total ${key} ${fmt(totals[key])} exceeds baseline ${fmt(budget.baseline[key])} x ${budget.tolerance} = ${fmt(limit)}`);
        }
      }
    }

    const top = (key) => [...rows].sort((a, b) => b[key] - a[key]).slice(0, 10)
      .map((row) => `    ${fmt(row[key]).padStart(8)}  ${row.file}`).join("\n");
    const lines = [
      "",
      `Test budget (${relative(process.cwd(), this.budgetPath)}): files ${rows.length}, ` +
        `import total ${fmt(totals.importMs)}, test total ${fmt(totals.testMs)}` +
        (wholeSuite ? ` (baseline ${fmt(budget.baseline.importMs)} / ${fmt(budget.baseline.testMs)}, tolerance x${budget.tolerance})` : " (partial run: totals not checked)"),
      "  slowest imports:", top("importMs"),
      "  slowest test files:", top("testMs"),
    ];
    if (violations.length) {
      lines.push("", "  WARNING: TEST TIME BUDGET EXCEEDED (advisory):", ...violations.map((v) => `    - ${v}`), "",
        "  Investigate slow imports/tests; machine contention can also increase these measurements.",
        `  Baselines and warning thresholds: ${relative(process.cwd(), this.budgetPath)}.`);
    }
    process.stderr.write(lines.join("\n") + "\n");
  }
}

/** Longer than the slowest single test takes on a slow machine (four minutes on a fast one). */
const STALL_MS = 15 * 60_000;

/** This run's forked test workers; its other children, such as esbuild, stay. Windows has no `ps`: there the run ends. */
function testWorkers() {
  if (process.platform === "win32") return [];
  return execFileSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match && Number(match[2]) === process.pid && /vitest.*[\\/]workers[\\/]/.test(match[3]))
    .map((match) => Number(match[1]));
}

function fmt(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

// Also used by browser performance checks; functional assertions stay separate.
export function warnTimeBudget(label, measuredMs, limitMs) {
  if (!Number.isFinite(measuredMs) || !Number.isFinite(limitMs)) {
    throw new TypeError(`Invalid timing measurement or budget for ${label}`);
  }
  if (measuredMs > limitMs) {
    console.warn(`WARNING: ${label} took ${measuredMs}ms (budget ${limitMs}ms; advisory)`);
  }
}
