import { sweepTaskWorktrees } from "../../src/taskWorktree.js";
import { takeWorkspaceSweepContinuation } from "../../src/workspaceFilePages.js";

/**
 * Sweeps until nothing is left over, as the daemon does. One pass has a time
 * budget, and on a busy machine it ends before it has looked at everything.
 * Answers with how many worktrees all passes removed.
 */
export async function sweepAll(input: Parameters<typeof sweepTaskWorktrees>[0]): Promise<number> {
  let removed = 0;
  takeWorkspaceSweepContinuation();
  do removed += await sweepTaskWorktrees(input);
  while (takeWorkspaceSweepContinuation());
  return removed;
}
