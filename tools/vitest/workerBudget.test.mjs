import assert from "node:assert/strict";
import test from "node:test";
import { workerBudget } from "./workerBudget.mjs";

const machine = { workerMb: 800, cap: 16, argv: [], cpus: 32, freeMb: 40_000, totalMb: 48_000 };

test("a requested number wins over what the machine has room for", () => {
  assert.equal(workerBudget({ ...machine, argv: ["run", "--maxWorkers=5"] }), 5);
  assert.equal(workerBudget({ ...machine, argv: ["run", "--maxWorkers", "20"], freeMb: 1_000 }), 20);
  assert.equal(workerBudget({ ...machine, argv: ["--max-workers=50%"] }), "50%");
  assert.equal(workerBudget({ ...machine, argv: ["run", "--maxWorkers=x"] }), 16);
});

test("a run takes fewer workers when other runs hold the memory", () => {
  assert.equal(workerBudget(machine), 16);
  assert.equal(workerBudget({ ...machine, freeMb: 12_000 }), 6);
  assert.equal(workerBudget({ ...machine, freeMb: 500 }), 2);
});

test("never more than the processors allow", () => {
  assert.equal(workerBudget({ ...machine, cpus: 4 }), 3);
  assert.equal(workerBudget({ ...machine, cpus: 1 }), 1);
});
