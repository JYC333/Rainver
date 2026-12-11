import { stat } from "node:fs/promises";
import { runLocationGit } from "@rainver/folder-read";

interface WorkspaceStatusReport {
  location_id: string;
  branch: string | null;
  git_head: string | null;
  dirty: boolean | null;
  execution_ready: boolean;
}

/** A command's trimmed output, or `null` when it failed, timed out, or printed nothing. */
async function git(args: string[], cwd: string): Promise<string | null> {
  try {
    // An Agent may have written this checkout's `.git/`; nothing it planted
    // there may run as the daemon (`runLocationGit`).
    const result = await runLocationGit(args, cwd, 5_000);
    return result.code === 0 && !result.incomplete ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

export async function collectWorkspaceStatus(
  workspaces: Record<string, string>,
): Promise<WorkspaceStatusReport[]> {
  const locations = Object.entries(workspaces);
  const reports: WorkspaceStatusReport[] = [];
  for (let start = 0; start < locations.length; start += 4) {
    const batch = locations.slice(start, start + 4);
    reports.push(...await Promise.all(batch.map(([id, root]) => workspaceStatus(id, root))));
  }
  return reports;
}

async function workspaceStatus(location_id: string, root: string): Promise<WorkspaceStatusReport> {
  const info = await stat(root).catch(() => null);
  const report = { location_id, execution_ready: info?.isDirectory() ?? false, branch: null, git_head: null, dirty: null };
  if (!report.execution_ready) return report;
  let oid: string | null = null;
  let head: string | null = null;
  let dirty = false;
  let remainder: Buffer = Buffer.alloc(0);
  const status = await runLocationGit(["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-z"], root, 5_000, {
    // A background observation need not write the index. Git still applies
    // the usual configuration guard and reports command failures as unknown.
    env: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    onStdout(chunk) {
      if (dirty) return true;
      let bytes = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
      while (bytes.length) {
        if (bytes[0] !== 35) { // Porcelain v2 headers start with '#'.
          dirty = true;
          break;
        }
        const end = bytes.indexOf(0);
        if (end < 0) break;
        const header = bytes.toString("utf8", 0, end);
        if (header.startsWith("# branch.oid ")) oid = header.slice(13);
        if (header.startsWith("# branch.head ")) head = header.slice(14);
        bytes = bytes.subarray(end + 1);
      }
      remainder = dirty ? Buffer.alloc(0) : bytes;
      return true;
    },
  }).catch(() => null);
  if (status?.code === 0 && !status.incomplete) return {
    ...report, git_head: oid === "(initial)" ? null : oid,
    branch: oid === "(initial)" ? null : head === "(detached)" ? "HEAD" : head,
    dirty,
  };
  if (status?.stderr.startsWith("fatal: not a git repository")) return report;
  // A damaged or oversized index can prevent status while HEAD is still readable.
  if (await git(["rev-parse", "--is-inside-work-tree"], root) !== "true") return report;
  const [branch, git_head] = await Promise.all([
    git(["rev-parse", "--abbrev-ref", "HEAD"], root), git(["rev-parse", "HEAD"], root),
  ]);
  return { ...report, branch, git_head };
}
