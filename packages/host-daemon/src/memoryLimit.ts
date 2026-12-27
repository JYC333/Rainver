import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const UNIT = "rainver-host.service";
const GIB = 1024 ** 3;
const MIN_BYTES = 2 * GIB;

type Systemctl = (args: string[]) => Promise<string>;
const systemctl: Systemctl = (args) => new Promise((resolve, reject) => {
  execFile("systemctl", ["--user", ...args], (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** The systemd value for what the person typed: `70%`, `24G`, or `off`. */
export function memoryLimitValue(input: string): string {
  if (input === "off") return "infinity";
  const percent = /^(\d{1,3})%$/.exec(input);
  if (percent && Number(percent[1]) >= 10 && Number(percent[1]) <= 100) return `${Number(percent[1])}%`;
  const size = /^(\d{1,6})([MG])$/i.exec(input);
  if (size) {
    const unit = size[2]!.toUpperCase();
    if (Number(size[1]) * (unit === "G" ? GIB : 1024 ** 2) >= MIN_BYTES) return `${Number(size[1])}${unit}`;
  }
  throw new Error("the memory limit is a percentage from 10% to 100%, a size of at least 2G such as 24G, 'default' or 'off'");
}

/** Next to the installed unit. Installs and updates rewrite the unit and leave this file alone. */
function overrideDirectory(env: NodeJS.ProcessEnv): string {
  return join(env.RAINVER_HOST_SYSTEMD_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user"), `${UNIT}.d`);
}

/** Sets this machine's limit for the daemon, its Agents and what they run. The running service takes it at once. */
export async function setMemoryLimit(input: string, env: NodeJS.ProcessEnv = process.env, run: Systemctl = systemctl): Promise<void> {
  const value = input === "default" ? null : memoryLimitValue(input);
  requireService(env);
  const directory = overrideDirectory(env);
  const file = join(directory, "memory.conf");
  if (value === null) await rm(file, { force: true });
  else {
    await mkdir(directory, { recursive: true });
    await writeFile(file, `# Written by 'rainver-host memory-limit'.\n[Service]\nMemoryMax=${value}\n${value === "infinity" ? "MemorySwapMax=infinity\n" : ""}`);
  }
  await run(["daemon-reload"]);
}

/** What systemd applies now, in words. */
export async function describeMemoryLimit(env: NodeJS.ProcessEnv = process.env, run: Systemctl = systemctl): Promise<string> {
  requireService(env);
  const shown = new Map((await run(["show", UNIT, "-p", "MemoryMax", "-p", "MemoryCurrent"])).split("\n")
    .map((line) => line.split("=", 2) as [string, string]));
  const size = (name: string) => {
    const bytes = Number(shown.get(name));
    return Number.isFinite(bytes) && bytes > 0 && bytes < 2 ** 60 ? `${(bytes / GIB).toFixed(1)} GiB` : null;
  };
  return `Memory limit: ${size("MemoryMax") ?? "none"}. In use now: ${size("MemoryCurrent") ?? "unknown"}.`;
}

function requireService(env: NodeJS.ProcessEnv): void {
  if (process.platform !== "linux" || !env.RAINVER_HOST_INSTALL_ROOT) {
    throw new Error("The memory limit belongs to the installed Linux service; this Host has none.");
  }
}

/**
 * Out of memory, Linux then ends an Agent or what it runs before the daemon that
 * supervises every Run. Best effort: other systems have no such file.
 */
export function endBeforeDaemon(pid: number | undefined): void {
  if (!pid) return;
  try { writeFileSync(`/proc/${pid}/oom_score_adj`, "500"); } catch { /* not Linux, or already gone */ }
}
