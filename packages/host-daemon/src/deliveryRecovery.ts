import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { HOST_RUN_DIFF_MAX_CHARS, type HostRunDiffReceipt, type HostRunDiffUpload, type HostRunOutputsReceipt, type HostRunOutputsUpload } from "@rainver/protocol";
import { ApiError, uploadRunDiff, uploadRunOutputs } from "./api.js";
import { configDir } from "./config.js";
import { writeJsonDurable, writeTextDurable } from "./durableFile.js";
import { collectOutputFiles, readOutputEntries } from "./outputFiles.js";

/**
 * A Run's diff or output that the control plane has not confirmed keeping is
 * held under `run-delivery-recovery/attempt-*` (`execution.ts`):
 * `receipt.json` names the Run and launch and carries the diff payload (for a
 * diff longer than an upload takes, what an upload sends of it: the whole text
 * is beside it in `diff.patch`), and `outputs/` is the Run's output directory, moved there intact. A copy is
 * removed only when every piece of content in it is confirmed kept by an
 * upload receipt — each file by its exact relative path and the digest of the
 * bytes the control plane stored, the diff text by `diff_state` and its
 * digest — or when it holds no
 * content at all. This module delivers copies again and decides what each is:
 *
 * - delivered: every part landed and its receipt confirms all the content,
 *   so the copy is redundant and removed;
 * - empty: no diff text and no file; nothing to keep, removed without an
 *   upload (a normal exit still sends its empty upload, which records a
 *   missing declared output and the delivery state);
 * - refused or unconfirmed: the control plane will never accept it (the
 *   attempt ended or was superseded, the Run is not this Host's, the payload
 *   is invalid), or accepted it without confirming some of the content (the
 *   collector left a file out, the control plane skipped it, an older
 *   control plane gave no receipt). `verdict.json` lists what is only here and
 *   the copy is not retried. It is kept; nothing here deletes one by age;
 * - transient (unreachable, 5xx, auth, rate limit): left as is for a later pass.
 */
export function recoveryRoot(): string {
  return join(configDir(), "run-delivery-recovery");
}

export type UploadOutcome<T = unknown> =
  | { kind: "delivered"; receipt: T }
  | { kind: "refused"; reason: string }
  | { kind: "transient"; error: string };

/** A 4xx the control plane gives for an upload it will never accept, whatever is retried. */
export function uploadRefusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const status = error.statusCode;
  if (status < 400 || status >= 500 || status === 401 || status === 403 || status === 408 || status === 429) return null;
  return error.code ?? `http_${status}`;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One upload, retried within the Run's exit for a transient failure only. The
 * attempt is still open then; once `complete` is sent the control plane closes
 * its outputs, so a later retry of the same launch can only be refused.
 */
export async function deliverWithRetry<T>(
  upload: () => Promise<T>,
  delaysMs: readonly number[] = [1_000, 4_000],
  wait: (ms: number) => Promise<void> = pause,
): Promise<UploadOutcome<T>> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { kind: "delivered", receipt: await upload() };
    } catch (error) {
      const refused = uploadRefusal(error);
      if (refused) return { kind: "refused", reason: refused };
      const delay = delaysMs[attempt];
      if (delay === undefined) return { kind: "transient", error: errorText(error) };
      await wait(delay);
    }
  }
}

/** Whether a diff payload holds change text only this Host may have. */
export function diffHasContent(diff: HostRunDiffUpload | null | undefined): boolean {
  return typeof diff?.diff === "string" && (diff.truncated === true || diff.diff.trim().length > 0);
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).digest("hex");
}

/**
 * The diff is confirmed kept when there is nothing to keep or the receipt
 * says the stored text's digest is that of this exact text. `stored` alone is not
 * enough: a replay of the same launch answers what its first delivery kept,
 * which can be other text. A truncated payload is never confirmed: the rest of
 * the diff was not sent.
 */
export function diffConfirmed(diff: HostRunDiffUpload | null | undefined, receipt: HostRunDiffReceipt | null | undefined): boolean {
  const content = diff?.diff;
  if (!content || !diffHasContent(diff)) return true;
  if (diff?.truncated) return false;
  return receipt?.diff_state === "stored" && receipt.diff_sha256 === sha256Hex(content);
}

/** A file this Host still holds: the relative name an upload would use, and how to read its current bytes. */
export interface LocalOutputFile {
  name: string;
  /** Absent for a path that cannot be represented in the output protocol. */
  read?: () => Promise<Buffer>;
}

/** A regular file's bytes, never through a symbolic link. */
async function readRegularFile(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Every regular file under an output directory. The name joins the real path
 * components with `/` and nothing else: on Linux a backslash is an ordinary
 * file-name character, so `nested\a.txt` (one file) and `nested/a.txt` (a file
 * in a directory) stay two names, and a name with a backslash is never one an
 * upload can have kept (the control plane refuses it).
 */
export async function listOutputFiles(dir: string): Promise<LocalOutputFile[]> {
  const files: LocalOutputFile[] = [];
  const directories = [{ path: dir, prefix: "" }];
  while (directories.length > 0) {
    const { path, prefix } = directories.pop()!;
    const entries = await readOutputEntries(path).catch((error: NodeJS.ErrnoException) => {
      if (!prefix && error.code === "ENOENT") return [];
      throw error;
    });
    for (const { entry, name } of entries) {
      if (!entry.isFile() && !entry.isDirectory()) continue;
      if (name === null) {
        // Keep this file or entire subtree. The decoded spelling might open
        // a different entry with the same replacement characters.
        files.push({ name: `${prefix}[filename bytes: ${entry.name.toString("hex")}]` });
        continue;
      }
      const child = join(path, name);
      if (entry.isDirectory()) directories.push({ path: child, prefix: `${prefix}${name}/` });
      else files.push({ name: `${prefix}${name}`, read: () => readRegularFile(child) });
    }
  }
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Files held only in a recovery receipt (the output directory was not moved): their bytes are the receipt's. */
export function receiptOutputFiles(files: HostRunOutputsUpload["files"]): LocalOutputFile[] {
  return files.map((file) => ({ name: file.name, read: async () => Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8") }));
}

/**
 * The files not proven kept: all of them without a receipt digest. A file is
 * confirmed only when the receipt names exactly its relative path with the
 * digest of the bytes it holds now, so a file changed after collection, a
 * replay answered with another delivery's bytes, and a differently spelled
 * path all stay. A file that cannot be read is not confirmed.
 */
export async function unconfirmedFiles(files: readonly LocalOutputFile[], receipt: HostRunOutputsReceipt | null | undefined): Promise<string[]> {
  const digests = new Map<string, string>();
  for (const file of receipt?.persisted_files ?? []) digests.set(file.name, file.sha256);
  const pending: string[] = [];
  for (const file of files) {
    const expected = digests.get(file.name);
    const actual = expected && file.read ? await file.read().then(sha256Hex, () => null) : null;
    if (!expected || actual !== expected) pending.push(file.name);
  }
  return pending;
}

export interface RecoveryReceipt {
  run_id: string;
  launch_id: string;
  diff: HostRunDiffUpload | null;
  files: HostRunOutputsUpload["files"] | null;
}

/** Writes a copy's receipt, and first the whole text of a diff too long to be part of it. */
export async function saveRecoveryReceipt(dir: string, receipt: RecoveryReceipt): Promise<void> {
  const text = receipt.diff?.diff;
  if (receipt.diff && text && text.length > HOST_RUN_DIFF_MAX_CHARS) {
    await writeTextDurable(join(dir, "diff.patch"), text);
    receipt = { ...receipt, diff: { ...receipt.diff, diff: text.slice(0, HOST_RUN_DIFF_MAX_CHARS), truncated: true } };
  }
  await writeJsonDurable(join(dir, "receipt.json"), receipt);
}

export const RECOVERY_VERDICT_VERSION = 2;

export interface RecoveryVerdict {
  version: typeof RECOVERY_VERDICT_VERSION;
  /** `refused`: the control plane will not take it. `unconfirmed`: it took it without confirming all of it. */
  state: "refused" | "unconfirmed";
  reasons: string[];
  /** The diff text here is not confirmed kept. */
  pending_diff: boolean;
  /** Output files here not confirmed kept (at most 200 names; `output_files` counts them all). */
  pending_files: string[];
  /** Files in the kept output directory (or the receipt's, without one). */
  output_files: number;
  /** Nothing here is only here. Always false for a copy that is kept: one with nothing pending is removed. */
  reclaimable: boolean;
  checked_at: string;
}

export interface RecoveryPassResult {
  delivered: number;
  refused: number;
  transient: number;
  skipped: number;
  /** Copies with no content (removed) and earlier verdicts judged again without an upload. */
  empty: number;
  rejudged: number;
}

export interface RecoveryPassOptions {
  serverUrl: string;
  token: string;
  log: (line: string) => void;
  root?: string;
  /** A copy younger than this may still be being written by a Run's exit. */
  minAgeMs?: number;
  /** Bounded per pass; the rest wait for the next one. */
  limit?: number;
  now?: () => number;
  uploadDiff?: typeof uploadRunDiff;
  uploadOutputs?: typeof uploadRunOutputs;
}

function parseReceipt(value: unknown): RecoveryReceipt | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (typeof r.run_id !== "string" || typeof r.launch_id !== "string") return null;
  const diff = r.diff && typeof r.diff === "object" ? r.diff as HostRunDiffUpload : null;
  const files = Array.isArray(r.files) ? r.files as HostRunOutputsUpload["files"] : null;
  return { run_id: r.run_id, launch_id: r.launch_id, diff, files };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

/** A verdict for content still only here, or null when nothing is. */
export function recoveryVerdict(input: {
  state: RecoveryVerdict["state"];
  reasons: readonly string[];
  pendingDiff: boolean;
  pendingFiles: readonly string[];
  outputFiles: number;
  now: number;
}): RecoveryVerdict | null {
  if (!input.pendingDiff && input.pendingFiles.length === 0) return null;
  return {
    version: RECOVERY_VERDICT_VERSION,
    state: input.state,
    reasons: [...new Set(input.reasons)],
    pending_diff: input.pendingDiff,
    pending_files: input.pendingFiles.slice(0, 200),
    output_files: input.outputFiles,
    reclaimable: false,
    checked_at: new Date(input.now).toISOString(),
  };
}

/** Attempts every recovery copy not yet judged, oldest name first. Never throws for one copy. */
export async function retryDeliveryRecovery(options: RecoveryPassOptions): Promise<RecoveryPassResult> {
  const root = options.root ?? recoveryRoot();
  const minAgeMs = options.minAgeMs ?? 60_000;
  const limit = options.limit ?? 100;
  const now = options.now ?? Date.now;
  const uploadDiff = options.uploadDiff ?? uploadRunDiff;
  const uploadOutputs = options.uploadOutputs ?? uploadRunOutputs;
  const result: RecoveryPassResult = { delivered: 0, refused: 0, transient: 0, skipped: 0, empty: 0, rejudged: 0 };
  const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  let attempted = 0;
  for (const name of names.filter((entry) => entry.startsWith("attempt-")).sort()) {
    if (attempted >= limit) break;
    const dir = join(root, name);
    try {
      const receiptPath = join(dir, "receipt.json");
      const info = await stat(receiptPath).catch(() => null);
      if (!info || now() - info.mtimeMs < minAgeMs) { result.skipped += 1; continue; }
      // First, without the receipt: nearly every copy here is judged, and a receipt can be hundreds of megabytes.
      const verdictPath = join(dir, "verdict.json");
      const judged = await exists(verdictPath);
      const earlier = judged ? await readJson(verdictPath).catch(() => null) as { version?: unknown; reasons?: unknown } | null : null;
      if (earlier?.version === RECOVERY_VERDICT_VERSION) { result.skipped += 1; continue; }
      const receipt = parseReceipt(await readJson(receiptPath));
      if (!receipt) { result.skipped += 1; options.log(`delivery recovery ${name}: receipt is unreadable; left in place`); continue; }
      const outputsDir = join(dir, "outputs");
      const hasOutputsDir = await exists(outputsDir);
      // Every file kept, not only those an upload would carry: a file too
      // large or of a type the upload leaves out is still the Run's.
      const receiptFiles = receiptOutputFiles(receipt.files ?? []);
      const kept = [...await listOutputFiles(outputsDir), ...receiptFiles];
      const keptNames = kept.map((file) => file.name);
      if (judged) {
        // A verdict from before receipts named what was kept: nothing in the
        // copy was confirmed, so all of its content is still only here.
        const again = recoveryVerdict({ state: "refused", reasons: Array.isArray(earlier?.reasons) ? earlier.reasons as string[] : [],
          pendingDiff: diffHasContent(receipt.diff), pendingFiles: keptNames, outputFiles: kept.length, now: now() });
        if (!again) {
          await rm(dir, { recursive: true, force: true });
          result.empty += 1;
          options.log(`delivery recovery ${name} (run ${receipt.run_id}): held no diff or file; removed`);
        } else {
          await writeJsonDurable(verdictPath, again);
          result.rejudged += 1;
        }
        continue;
      }
      if (!diffHasContent(receipt.diff) && kept.length === 0) {
        await rm(dir, { recursive: true, force: true });
        result.empty += 1;
        options.log(`delivery recovery ${name} (run ${receipt.run_id}): held no diff or file; removed`);
        continue;
      }
      attempted += 1;
      // The moved directory is the source of truth for the files; the receipt
      // only holds them when collection had already succeeded.
      const files = hasOutputsDir ? await collectOutputFiles(outputsDir) : receipt.files;
      const diffOutcome = receipt.diff
        ? await deliverWithRetry(() => uploadDiff(options.serverUrl, options.token, receipt.run_id, { ...receipt.diff!, launch_id: receipt.launch_id }), [])
        : null;
      const outputOutcome = files !== null
        ? await deliverWithRetry(() => uploadOutputs(options.serverUrl, options.token, receipt.run_id, { launch_id: receipt.launch_id, files }), [])
        : null;
      const outcomes = [diffOutcome, outputOutcome].filter((outcome) => outcome !== null);
      const transient = outcomes.find((outcome) => outcome.kind === "transient");
      if (transient) {
        result.transient += 1;
        options.log(`delivery recovery ${name} (run ${receipt.run_id}): will retry: ${transient.error}`);
        continue;
      }
      const refusals = outcomes.flatMap((outcome) => outcome.kind === "refused" ? [outcome.reason] : []);
      const pendingDiff = diffHasContent(receipt.diff) && !(diffOutcome?.kind === "delivered" && diffConfirmed(receipt.diff, diffOutcome.receipt));
      // Files only count as kept when an output upload of this copy confirmed
      // each exact path with the digest of the bytes held here.
      // Re-read the directory after the requests: a file created while they
      // were in flight was not part of the original inventory.
      const remaining = [...await listOutputFiles(outputsDir), ...receiptFiles];
      const pendingFiles = [...new Set(await unconfirmedFiles(remaining, outputOutcome?.kind === "delivered" ? outputOutcome.receipt : null))];
      const verdict = recoveryVerdict({
        state: refusals.length > 0 ? "refused" : "unconfirmed",
        reasons: refusals.length > 0 ? refusals : ["not_confirmed"],
        pendingDiff, pendingFiles, outputFiles: new Set(remaining.map((file) => file.name)).size, now: now(),
      });
      if (!verdict) {
        await rm(dir, { recursive: true, force: true });
        result.delivered += 1;
        options.log(`delivery recovery ${name} (run ${receipt.run_id}): delivered and confirmed; recovery copy removed`);
        continue;
      }
      await writeJsonDurable(verdictPath, verdict);
      result.refused += 1;
      options.log(`delivery recovery ${name} (run ${receipt.run_id}): ${verdict.state} (${verdict.reasons.join(", ")}); kept with ${pendingFiles.length} unconfirmed file(s)${pendingDiff ? " and the diff" : ""}, not retried`);
    } catch (error) {
      result.transient += 1;
      options.log(`delivery recovery ${name}: ${errorText(error)}; left in place`);
    }
  }
  return result;
}

let passInFlight: Promise<void> | null = null;

/** One pass at a time per daemon, started at each connection; failures are logged, never thrown. */
export function retryDeliveryRecoveryOnce(serverUrl: string, token: string, log: (line: string) => void): void {
  if (passInFlight) return;
  passInFlight = retryDeliveryRecovery({ serverUrl, token, log })
    .then((result) => {
      if (result.delivered || result.refused || result.transient || result.empty || result.rejudged) {
        log(`delivery recovery: ${result.delivered} delivered, ${result.refused} kept with unconfirmed content, ${result.empty} empty removed, ${result.rejudged} judged again, ${result.transient} to retry`);
      }
    }, (error: unknown) => log(`delivery recovery pass failed: ${errorText(error)}`))
    .finally(() => { passInFlight = null; });
}
