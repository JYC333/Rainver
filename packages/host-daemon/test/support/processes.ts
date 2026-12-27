import { readFileSync } from "node:fs";

/**
 * Whether a process that the case started has ended (Linux): it is gone, or a
 * zombie that was not reaped yet. That is asked once, by reading, because it can
 * end at any moment: before its file is opened there is no such file (ENOENT),
 * after that no such process (ESRCH). Any other error does not tell, and is thrown.
 */
export function hasEnded(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) throw new RangeError(`Not a process: ${pid}`);
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return true;
    throw error;
  }
  // `pid (comm) state …`: comm may contain spaces and parentheses.
  return /^[ZX]$/.test(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
}
