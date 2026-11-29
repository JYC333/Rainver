import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, openSync, writeSync, constants, createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { looksSecretLikePath, runLocationGit } from "@rainver/folder-read";
import { DevelopmentVerificationHostCapabilitySchema, PREVIEW_MAX_BYTES, type DevelopmentVerificationResult, type HostDevelopmentVerification } from "@rainver/protocol";
import { captureWorkspaceTree } from "./gitDiff.js";
import { configDir } from "./config.js";
import { activeDevelopmentWorkspace } from "./execution.js";

const DOCKER = "/usr/bin/docker";
const DOCKER_HOST_ARGS = ["--host", "unix:///var/run/docker.sock"];
const LABEL_KEY = "io.rainver.development-verification";
const CHILD_ENV = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8" };
const exec = promisify(execFile);
const ARCHIVE_LIMIT = 256 * 1024 * 1024;
const PNG_LIMIT = PREVIEW_MAX_BYTES;
const TIME_LIMIT = 450;
const ARTIFACT_PREFIX = "RAINVER_VERIFICATION_SCREENSHOT ";
const EXEC_OUTPUT_LIMIT = 12 * 1024 * 1024;
let busy = false;

export function developmentVerificationConfig(env = process.env) {
  const image = env.RAINVER_DEVELOPMENT_VERIFICATION_IMAGE;
  const locations = (env.RAINVER_DEVELOPMENT_VERIFICATION_LOCATIONS ?? "").split(",").map(id => id.trim()).filter(Boolean);
  if (process.platform !== "linux" || !image || !/^sha256:[a-f0-9]{64}$/.test(image)
    || !DevelopmentVerificationHostCapabilitySchema.safeParse({ version: 1, workspace_location_ids: locations }).success) return null;
  return { image, locations };
}

function scratchRoot(): string {
  return join(configDir(), "development-verification");
}

function installationLabel(): string {
  const installation = createHash("sha256").update(configDir()).digest("hex").slice(0, 24);
  return `${LABEL_KEY}=${installation}`;
}

/** Runs under the daemon's exclusive lease, before accepting new work. */
export async function cleanInterruptedDevelopmentVerifications(): Promise<void> {
  await rm(scratchRoot(), { recursive: true, force: true });
  if (!developmentVerificationConfig()) return;
  const options = { env: CHILD_ENV, timeout: 5000 };
  const { stdout } = await exec(DOCKER, [...DOCKER_HOST_ARGS, "ps", "-aq", "--filter", `label=${installationLabel()}`], options);
  const containers = stdout.split("\n").filter(id => /^[a-f0-9]{12,64}$/.test(id));
  if (containers.length) await exec(DOCKER, [...DOCKER_HOST_ARGS, "rm", "-f", "-v", ...containers], options);
}

export function developmentVerificationContainerArgs(
  image: string, name: string, args: string[],
): string[] {
  return [...DOCKER_HOST_ARGS, "run", "--rm", "--interactive", "--init", "--name", name,
    "--label", installationLabel(), "--pull=never", "--network=none", "--read-only", "--user=1000:1000", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--pids-limit=384", "--cpus=2", "--memory=4g",
    "--memory-swap=4g", "--shm-size=256m", "--log-driver=none",
    "--tmpfs=/tmp:rw,nosuid,nodev,size=768m,mode=1777",
    "--tmpfs=/work:rw,exec,nosuid,nodev,size=2560m,uid=1000,gid=1000,mode=0700",
    "--tmpfs=/out:rw,nosuid,nodev,noexec,size=32m,uid=1000,gid=1000,mode=0700",
    // The PostgreSQL base image declares a VOLUME. Mask it to prevent an anonymous disk mount.
    "--tmpfs=/var/lib/postgresql:ro,nosuid,nodev,noexec,size=1m",
    "--entrypoint=/usr/bin/timeout", image, "--kill-after=5s", `${TIME_LIMIT}s`,
    "/usr/local/bin/rainver-development-verification", ...args];
}

export async function exportDevelopmentSnapshot(cwd: string, tree: string, destination: string): Promise<void> {
  const files = await runLocationGit(["ls-tree", "-r", "-z", "--name-only", tree], cwd, 20_000, { maxOutputBytes: 2 * 1024 * 1024 });
  if (files.code !== 0 || files.incomplete) throw new Error("verification_snapshot_unavailable");
  const exclusions = files.stdout.split("\0").filter(path => path && (looksSecretLikePath(path) || /(?:^|\/)(?:\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials)$/.test(path)));
  if (exclusions.length > 500) throw new Error("verification_snapshot_unavailable");
  let size = 0;
  const fd = openSync(destination, "wx", 0o600);
  try {
    const result = await runLocationGit([
      "-c", "tar.umask=0022", "archive", "--format=tar", tree, "--", ".",
      ...exclusions.map(path => `:(exclude,literal)${path}`),
    ], cwd, 30_000, { onStdout(chunk) {
      size += chunk.length;
      if (size > ARCHIVE_LIMIT) return false;
      try {
        for (let offset = 0; offset < chunk.length;) {
          const written = writeSync(fd, chunk, offset, chunk.length - offset);
          if (!written) return false;
          offset += written;
        }
        return true;
      } catch {
        return false;
      }
    } });
    if (result.code !== 0 || result.stopped || !size) throw new Error("verification_snapshot_unavailable");
  } finally {
    closeSync(fd);
  }
}

function decodeScreenshot(line: string): { name: string; bytes: Buffer } | null {
  if (!line.startsWith(ARTIFACT_PREFIX)) return null;
  const payload = line.slice(ARTIFACT_PREFIX.length);
  const split = payload.indexOf(" ");
  const name = payload.slice(0, split);
  const encoded = payload.slice(split + 1);
  if (split < 1 || !/^[a-z0-9_-]{1,64}\.png$/.test(name)
    || encoded.length > Math.ceil(PNG_LIMIT / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 24 || bytes.length > PNG_LIMIT || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    || bytes.toString("ascii", 12, 16) !== "IHDR"
    || [bytes.readUInt32BE(16), bytes.readUInt32BE(20)].some(size => size < 1 || size > 4096)) return null;
  return { name, bytes };
}

async function publishScreenshots(stdout: string, destination: string, jobId: string, live: () => boolean) {
  const names: string[] = [];
  if (!live() || await realpath(destination) !== destination) return names;
  // All output paths are constructed under the pinned Run directory.
  const dir = await open(destination, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const line of stdout.split("\n")) {
      if (!live() || names.length >= 4) break;
      const screenshot = decodeScreenshot(line);
      if (!screenshot) continue;
      const name = `verification-${jobId}-${screenshot.name}`;
      if (names.includes(name)) continue;
      const target = await open(join(`/proc/self/fd/${dir.fd}`, name), "wx", 0o600);
      try { await target.writeFile(screenshot.bytes); } finally { await target.close(); }
      names.push(name);
    }
  } finally {
    await dir.close();
  }
  return names;
}

export async function runDevelopmentVerification(runId: string | undefined, request: HostDevelopmentVerification): Promise<DevelopmentVerificationResult> {
  const result: DevelopmentVerificationResult = { status: "unavailable", tree: null, screenshots: [], output: "", reason: null };
  const config = developmentVerificationConfig();
  const current = () => runId ? activeDevelopmentWorkspace(runId, request.launch_id) : null;
  const work = current();
  if (!config || !work || work.locationId !== request.workspace_location_id || work.workspaceId !== request.workspace_id || !config.locations.includes(work.locationId)) return { ...result, reason: "verification_not_enabled" };
  if (busy) return { ...result, reason: "verification_host_busy" };
  busy = true;
  let scratch: string | undefined;
  let name: string | undefined;
  const stop = new AbortController();
  let monitor: ReturnType<typeof setInterval> | undefined;
  try {
    await mkdir(scratchRoot(), { recursive: true, mode: 0o700 });
    scratch = await mkdtemp(join(scratchRoot(), "job-"));
    const archive = join(scratch, "workspace.tar");
    result.tree = await captureWorkspaceTree(work.cwd, 10_000);
    if (!result.tree || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(result.tree)) throw new Error("verification_snapshot_unavailable");
    await exportDevelopmentSnapshot(work.cwd, result.tree, archive);
    if (!current()) return { ...result, status: "cancelled", reason: "verification_run_ended" };
    // The image consumes the archive over stdin. Scratch and artifacts stay on bounded container tmpfs.
    name = `rainver-verification-${randomUUID()}`;
    const check = request.check;
    const args = check.kind === "postgres" ? ["postgres", check.test] : ["browser", check.path, check.fixture ?? ""];
    monitor = setInterval(() => { if (!current()) stop.abort(); }, 500);
    const execution = await new Promise<{ code: number | string; stdout: string; stderr: string }>(resolve => {
      const child = execFile(DOCKER, developmentVerificationContainerArgs(config.image, name!, args),
        { signal: stop.signal, env: CHILD_ENV, timeout: (TIME_LIMIT + 15) * 1000, killSignal: "SIGKILL", maxBuffer: EXEC_OUTPUT_LIMIT },
        (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
      const input = createReadStream(archive);
      input.on("error", () => stop.abort());
      child.stdin?.on("error", () => input.destroy());
      if (child.stdin) input.pipe(child.stdin);
      child.once("close", () => input.destroy());
    });
    if (!current()) return { ...result, status: "cancelled", reason: "verification_run_ended" };
    result.output = execution.stderr.trim().slice(-5000);
    if (check.kind === "browser") result.screenshots = await publishScreenshots(execution.stdout, work.outputs, request.job_id, () => Boolean(current()));
    if (execution.code === 0 && (check.kind === "postgres" || result.screenshots.length)) return { ...result, status: "passed" };
    if (execution.code === 0) return { ...result, status: "failed", reason: "verification_screenshot_missing" };
    if (execution.code === 137) return { ...result, status: "failed", reason: "verification_resource_limit" };
    if (execution.code === 124) return { ...result, status: "failed", reason: "verification_timed_out" };
    if ([78, 125, 126, 127].includes(Number(execution.code))) return { ...result, reason: "verification_environment_unavailable" };
    return { ...result, status: "failed", reason: "verification_check_failed" };
  } catch (error) {
    return { ...result, reason: error instanceof Error && error.message === "verification_snapshot_unavailable"
      ? error.message : "verification_execution_unavailable" };
  } finally {
    if (monitor) clearInterval(monitor);
    if (name) await exec(DOCKER, [...DOCKER_HOST_ARGS, "rm", "-f", "-v", name], { env: CHILD_ENV, timeout: 5000 }).catch(() => {});
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    busy = false;
  }
}
