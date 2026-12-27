import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOST_RUN_DIFF_MAX_CHARS } from "@rainver/protocol";
import { ApiError, uploadRunDiff, uploadRunOutputs } from "../src/api.js";
import { deliverWithRetry, diffConfirmed, listOutputFiles, recoveryRoot, retryDeliveryRecovery, saveRecoveryReceipt, sha256Hex, unconfirmedFiles, uploadRefusal } from "../src/deliveryRecovery.js";

let home: string;
let root: string;
let previousConfigDir: string | undefined;
const logs: string[] = [];
const log = (line: string) => { logs.push(line); };
const LATER = () => Date.now() + 120_000;

beforeEach(async () => {
  // Durable writes stay inside the Host's own config directory.
  home = await mkdtemp(join(tmpdir(), "rainver-delivery-recovery-"));
  previousConfigDir = process.env.RAINVER_HOST_CONFIG_DIR;
  process.env.RAINVER_HOST_CONFIG_DIR = home;
  root = recoveryRoot();
  await mkdir(root, { recursive: true });
  logs.length = 0;
});

afterEach(async () => {
  if (previousConfigDir === undefined) delete process.env.RAINVER_HOST_CONFIG_DIR;
  else process.env.RAINVER_HOST_CONFIG_DIR = previousConfigDir;
  await rm(home, { recursive: true, force: true });
});

async function copy(name: string, receipt: Record<string, unknown>, outputs?: Record<string, string | Buffer>): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "receipt.json"), JSON.stringify(receipt));
  if (outputs) {
    await mkdir(join(dir, "outputs"), { recursive: true });
    for (const [file, content] of Object.entries(outputs)) {
      await mkdir(join(dir, "outputs", file, ".."), { recursive: true });
      await writeFile(join(dir, "outputs", file), content);
    }
  }
  return dir;
}

const bytesOf = (file: { content: string; encoding?: "base64" }) => Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
/** A control plane that keeps every file it was sent, as the current one answers: names and digests of the stored bytes. */
const keepsAll = async (_url: string, _token: string, _runId: string, input: { files: Array<{ name: string; content: string; encoding?: "base64" }> }) =>
  ({ artifact_ids: [], skipped: [], persisted: input.files.map((file) => file.name),
    persisted_files: input.files.map((file) => ({ name: file.name, sha256: sha256Hex(bytesOf(file)) })) });
const storesDiff = async (_url?: string, _token?: string, _runId?: string, input?: { diff: string | null }) =>
  ({ artifact_id: "a", diff_state: "stored" as const, diff_sha256: input?.diff ? sha256Hex(input.diff) : null });
const verdictOf = async (dir: string) => JSON.parse(await readFile(join(dir, "verdict.json"), "utf8")) as Record<string, unknown>;

const attemptEnded = () => new ApiError(409, "This Run attempt has already ended; its outputs are closed", "attempt_ended");

describe("delivery recovery classification", () => {
  it("treats a control-plane refusal as final and an outage, auth or rate limit as transient", () => {
    expect(uploadRefusal(attemptEnded())).toBe("attempt_ended");
    expect(uploadRefusal(new ApiError(404, "Run not found for this host", "run_not_on_host"))).toBe("run_not_on_host");
    expect(uploadRefusal(new ApiError(422, "outputs upload is malformed"))).toBe("http_422");
    for (const status of [401, 403, 408, 429, 500, 502, 503]) expect(uploadRefusal(new ApiError(status, "x"))).toBeNull();
    expect(uploadRefusal(new Error("Could not reach the control plane"))).toBeNull();
  });

  it("retries only a transient failure, within its bounded delays", async () => {
    const waits: number[] = [];
    let calls = 0;
    const flaky = await deliverWithRetry(async () => { calls += 1; if (calls < 3) throw new Error("offline"); return "receipt"; }, [1, 2], async (ms) => { waits.push(ms); });
    expect(flaky).toEqual({ kind: "delivered", receipt: "receipt" });
    expect(waits).toEqual([1, 2]);
    calls = 0;
    expect(await deliverWithRetry(async () => { calls += 1; throw attemptEnded(); }, [1, 2], async () => {})).toEqual({ kind: "refused", reason: "attempt_ended" });
    expect(calls).toBe(1);
    expect(await deliverWithRetry(async () => { throw new Error("offline"); }, [1], async () => {})).toEqual({ kind: "transient", error: "offline" });
  });

  it("reads the refusal code the upload route sends at the top level", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(409, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: "This upload belongs to an attempt the Run has moved past", code: "attempt_superseded" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const error = await uploadRunOutputs(`http://127.0.0.1:${address.port}`, "token", "run", { launch_id: "l", files: [] }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiError);
      expect(uploadRefusal(error)).toBe("attempt_superseded");
    } finally {
      server.close();
    }
  });
});

describe("a diff longer than the control plane keeps", () => {
  const whole = "diff --git a/x b/x\n" + "+line\n".repeat(HOST_RUN_DIFF_MAX_CHARS / 4);

  it("is sent as the part that is kept, and the rest of it is never taken for delivered", async () => {
    let body = "";
    const server = createServer((request, response) => {
      request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => {
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ artifact_id: "d", diff_state: "truncated", diff_sha256: sha256Hex(whole.slice(0, HOST_RUN_DIFF_MAX_CHARS)) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const diff = { launch_id: "l", diff: whole, truncated: false };
      const receipt = await uploadRunDiff(`http://127.0.0.1:${address.port}`, "t", "run", diff);
      expect(JSON.parse(body)).toEqual({ launch_id: "l", diff: whole.slice(0, HOST_RUN_DIFF_MAX_CHARS), truncated: true });
      expect(diffConfirmed(diff, receipt)).toBe(false);
    } finally {
      server.close();
    }
  });

  it("stays whole beside its receipt, and in place once the kept part is delivered", async () => {
    const dir = join(root, "attempt-long");
    await mkdir(dir);
    await saveRecoveryReceipt(dir, { run_id: "run-l", launch_id: "l", diff: { launch_id: "l", diff: whole, truncated: false }, files: null });
    const sent: Array<{ length: number; truncated?: boolean }> = [];
    const stores = async (_url: string, _token: string, _runId: string, input: { diff: string | null; truncated?: boolean }) => {
      sent.push({ length: input.diff!.length, truncated: input.truncated });
      // Even an answer that claims the text was stored speaks only of the part it was sent.
      return { artifact_id: "a", diff_state: "stored" as const, diff_sha256: sha256Hex(input.diff!) };
    };
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER, uploadDiff: stores, uploadOutputs: keepsAll });
    expect(result, logs.join("\n")).toMatchObject({ delivered: 0, refused: 1, transient: 0 });
    expect(sent).toEqual([{ length: HOST_RUN_DIFF_MAX_CHARS, truncated: true }]);
    expect(await verdictOf(dir)).toMatchObject({ state: "unconfirmed", pending_diff: true });
    expect(await readFile(join(dir, "diff.patch"), "utf8")).toBe(whole);
  });
});

describe("upload receipts", () => {
  async function answering(body: unknown, run: (url: string) => Promise<void>) {
    const server = createServer((_request, response) => {
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      await run(`http://127.0.0.1:${address.port}`);
    } finally {
      server.close();
    }
  }

  it("reads which files and how much of the diff were kept, and nothing from an answer that does not say", async () => {
    await answering({ artifact_ids: ["x"], skipped: ["b.bin"], persisted: ["a.txt"] }, async (url) => {
      expect(await uploadRunOutputs(url, "t", "run", { launch_id: "l", files: [] })).toEqual({ artifact_ids: ["x"], skipped: ["b.bin"], persisted: ["a.txt"] });
    });
    // An older control plane's 201 names ids, not files: nothing is confirmed.
    await answering({ artifact_ids: ["x"], skipped: [] }, async (url) => {
      expect(await uploadRunOutputs(url, "t", "run", { launch_id: "l", files: [] })).toBeNull();
      expect(await uploadRunDiff(url, "t", "run", { launch_id: "l", diff: "+x" })).toBeNull();
    });
    await answering({ artifact_id: "d", diff_state: "truncated" }, async (url) => {
      const receipt = await uploadRunDiff(url, "t", "run", { launch_id: "l", diff: "+x" });
      expect(receipt).toEqual({ artifact_id: "d", diff_state: "truncated" });
      expect(diffConfirmed({ launch_id: "l", diff: "+x" }, receipt)).toBe(false);
    });
  });

  it("counts every file in the directory against the receipt's path and byte digest, including those the collector leaves out", async () => {
    const dir = join(home, "outputs");
    await mkdir(join(dir, "nested"), { recursive: true });
    await writeFile(join(dir, "a.txt"), "a");
    await writeFile(join(dir, "nested", "b.bin"), Buffer.from([0, 1, 2]));
    const files = await listOutputFiles(dir);
    expect(files.map((file) => file.name)).toEqual(["a.txt", "nested/b.bin"]);
    const a = { name: "a.txt", sha256: sha256Hex("a") };
    expect(await unconfirmedFiles(files, { artifact_ids: [], skipped: [], persisted: ["a.txt"], persisted_files: [a] })).toEqual(["nested/b.bin"]);
    // A name alone (an older control plane) proves nothing; nor does another file's digest.
    expect(await unconfirmedFiles(files, { artifact_ids: [], skipped: [], persisted: ["a.txt", "nested/b.bin"] })).toEqual(["a.txt", "nested/b.bin"]);
    expect(await unconfirmedFiles(files, { artifact_ids: [], skipped: [], persisted: ["a.txt"], persisted_files: [{ name: "a.txt", sha256: sha256Hex("b") }] })).toEqual(["a.txt", "nested/b.bin"]);
    expect(await unconfirmedFiles(files, null)).toEqual(["a.txt", "nested/b.bin"]);
    // Changed after collection: the digest no longer matches what is held now.
    await writeFile(join(dir, "a.txt"), "a, edited");
    expect(await unconfirmedFiles(files, { artifact_ids: [], skipped: [], persisted: ["a.txt"], persisted_files: [a] })).toEqual(["a.txt", "nested/b.bin"]);
    expect(diffConfirmed({ launch_id: "l", diff: "  " }, null)).toBe(true);
    expect(diffConfirmed({ launch_id: "l", diff: "+x" }, { artifact_id: null, diff_state: "review_basis" })).toBe(false);
    expect(diffConfirmed({ launch_id: "l", diff: "+x" }, { artifact_id: "d", diff_state: "stored" })).toBe(false);
    expect(diffConfirmed({ launch_id: "l", diff: "+x" }, { artifact_id: "d", diff_state: "stored", diff_sha256: sha256Hex("+y") })).toBe(false);
    expect(diffConfirmed({ launch_id: "l", diff: "+x" }, { artifact_id: "d", diff_state: "stored", diff_sha256: sha256Hex("+x") })).toBe(true);
  });

  it.skipIf(process.platform === "win32")("keeps a backslash file name and a backslash directory apart from the slash path they spell", async () => {
    const dir = join(home, "outputs-bs");
    await mkdir(join(dir, "nested"), { recursive: true });
    await mkdir(join(dir, "dir\\"), { recursive: true });
    await writeFile(join(dir, "nested\\a.txt"), "one file");
    await writeFile(join(dir, "nested", "a.txt"), "another");
    await writeFile(join(dir, "dir\\", "b.txt"), "in a backslash directory");
    const files = await listOutputFiles(dir);
    expect(files.map((file) => file.name).sort()).toEqual(["dir\\/b.txt", "nested/a.txt", "nested\\a.txt"].sort());
    const receipt = { artifact_ids: [], skipped: [], persisted: ["nested/a.txt"], persisted_files: [{ name: "nested/a.txt", sha256: sha256Hex("another") }] };
    expect((await unconfirmedFiles(files, receipt)).sort()).toEqual(["dir\\/b.txt", "nested\\a.txt"].sort());
  });
});

describe("retryDeliveryRecovery", () => {
  it("removes a copy only once every part landed and its receipt confirms all the content", async () => {
    const dir = await copy("attempt-a", { run_id: "run-1", launch_id: "launch-1", diff: { launch_id: "launch-1", diff: "+x", truncated: false }, files: null }, { "preview.txt": "hello" });
    const diffs: unknown[] = [];
    const outputs: unknown[] = [];
    const result = await retryDeliveryRecovery({
      serverUrl: "http://server", token: "t", log, root, now: LATER,
      uploadDiff: async (_url, _token, runId, input) => { diffs.push([runId, input]); return storesDiff(_url, _token, runId, input); },
      uploadOutputs: async (url, token, runId, input) => { outputs.push([runId, input]); return keepsAll(url, token, runId, input); },
    });
    expect(result).toMatchObject({ delivered: 1, refused: 0, transient: 0 });
    expect(diffs).toEqual([["run-1", { launch_id: "launch-1", diff: "+x", truncated: false }]]);
    expect(outputs).toEqual([["run-1", { launch_id: "launch-1", files: [{ name: "preview.txt", content: "hello" }] }]]);
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps a file the collector left out, one the control plane skipped, and everything an unknown receipt did not name", async () => {
    // The collector sends no non-raster binary; a 201 for the rest is not a receipt for it.
    const binary = await copy("attempt-f", { run_id: "run-6", launch_id: "launch-6", diff: null, files: [] }, { "report.pdf": Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]), "note.txt": "n" });
    const skipped = await copy("attempt-g", { run_id: "run-7", launch_id: "launch-7", diff: null, files: [] }, { "a.txt": "a", "b.txt": "b" });
    const legacy = await copy("attempt-h", { run_id: "run-8", launch_id: "launch-8", diff: null, files: [] }, { "c.txt": "c" });
    const sent: Record<string, string[]> = {};
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadOutputs: async (_url, _token, runId, input) => {
        sent[runId] = input.files.map((file) => file.name);
        if (runId === "run-6") return { artifact_ids: ["1"], skipped: [], persisted: ["note.txt"], persisted_files: [{ name: "note.txt", sha256: sha256Hex("n") }] };
        if (runId === "run-7") return { artifact_ids: ["2"], skipped: ["b.txt"], persisted: ["a.txt"], persisted_files: [{ name: "a.txt", sha256: sha256Hex("a") }] };
        return null;
      } });
    expect(sent["run-6"]).toEqual(["note.txt"]);
    expect(result, logs.join("\n")).toMatchObject({ delivered: 0, refused: 3 });
    expect(await verdictOf(binary)).toMatchObject({ version: 2, state: "unconfirmed", pending_files: ["report.pdf"], pending_diff: false, output_files: 2, reclaimable: false });
    expect(await readFile(join(binary, "outputs", "report.pdf"))).toEqual(Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]));
    expect(await verdictOf(skipped)).toMatchObject({ state: "unconfirmed", pending_files: ["b.txt"] });
    expect(await verdictOf(legacy)).toMatchObject({ state: "unconfirmed", pending_files: ["c.txt"] });
    expect(existsSync(join(skipped, "outputs", "b.txt")) && existsSync(join(legacy, "outputs", "c.txt"))).toBe(true);
  });

  it("removes neither file of a backslash name collision when one receipt names the slash path", async () => {
    const dir = await copy("attempt-n", { run_id: "run-14", launch_id: "launch-14", diff: null, files: [] }, { "nested\\a.txt": "only copy", "nested/a.txt": "delivered" });
    const sent: string[] = [];
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadOutputs: async (url, token, runId, input) => { sent.push(...input.files.map((file) => file.name)); return keepsAll(url, token, runId, input); } });
    // The collector never sends the backslash name: the Folder reader would read nested/a.txt for it.
    expect(sent).toEqual(["nested/a.txt"]);
    expect(result, logs.join("\n")).toMatchObject({ delivered: 0, refused: 1 });
    expect(await verdictOf(dir)).toMatchObject({ state: "unconfirmed", pending_files: ["nested\\a.txt"] });
    expect(await readFile(join(dir, "outputs", "nested\\a.txt"), "utf8")).toBe("only copy");
    expect(await readFile(join(dir, "outputs", "nested", "a.txt"), "utf8")).toBe("delivered");
  });

  it("keeps a copy whose replay is answered with other bytes than it holds", async () => {
    // The same launch delivered earlier; its stored file and diff differ from what this copy holds now.
    const dir = await copy("attempt-o", { run_id: "run-15", launch_id: "launch-15", diff: { launch_id: "launch-15", diff: "+new text", truncated: false }, files: null }, { "a.txt": "changed after collection" });
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadDiff: async () => ({ artifact_id: "d", diff_state: "stored", diff_sha256: sha256Hex("+old text") }),
      uploadOutputs: async () => ({ artifact_ids: ["1"], skipped: [], persisted: ["a.txt"], persisted_files: [{ name: "a.txt", sha256: sha256Hex("first delivery") }] }) });
    expect(result).toMatchObject({ delivered: 0, refused: 1 });
    expect(await verdictOf(dir)).toMatchObject({ state: "unconfirmed", pending_diff: true, pending_files: ["a.txt"] });
    expect(await readFile(join(dir, "outputs", "a.txt"), "utf8")).toBe("changed after collection");
  });

  it.skipIf(process.platform !== "linux")("keeps non-UTF-8 files and subtrees even when a lookalike file was delivered", async () => {
    const dir = await copy("attempt-byte-names", { run_id: "run", launch_id: "launch", diff: null, files: null }, {
      "a�.txt": "uploaded",
    });
    const output = join(dir, "outputs");
    const rawFile = Buffer.concat([Buffer.from(`${output}/a`), Buffer.of(0xff), Buffer.from(".txt")]);
    const rawDir = Buffer.concat([Buffer.from(`${output}/dir-`), Buffer.of(0xfe)]);
    await writeFile(rawFile, "only copy");
    await mkdir(rawDir);
    const nested = Buffer.concat([rawDir, Buffer.from("/b.txt")]);
    await writeFile(nested, "kept inside");
    const uploaded: string[] = [];
    const result = await retryDeliveryRecovery({
      serverUrl: "s", token: "t", log, root, now: LATER,
      uploadOutputs: async (url, token, runId, input) => {
        uploaded.push(...input.files.map(file => file.name));
        return keepsAll(url, token, runId, input);
      },
    });
    expect(uploaded).toEqual(["a�.txt"]);
    expect(result).toMatchObject({ delivered: 0, refused: 1 });
    expect(await verdictOf(dir)).toMatchObject({ reclaimable: false, output_files: 3 });
    expect(await readFile(rawFile, "utf8")).toBe("only copy");
    expect(await readFile(nested, "utf8")).toBe("kept inside");
  });

  it("retains files added during replay and earlier bytes kept in the receipt", async () => {
    const dir = await copy("attempt-added", {
      run_id: "run", launch_id: "launch", diff: null,
      files: [{ name: "a.txt", content: "previous bytes" }],
    }, { "a.txt": "current bytes" });
    const result = await retryDeliveryRecovery({
      serverUrl: "s", token: "t", log, root, now: LATER,
      uploadOutputs: async (url, token, runId, input) => {
        await writeFile(join(dir, "outputs", "late.txt"), "not uploaded");
        return keepsAll(url, token, runId, input);
      },
    });
    expect(result).toMatchObject({ delivered: 0, refused: 1 });
    expect(await verdictOf(dir)).toMatchObject({ pending_files: ["late.txt", "a.txt"], output_files: 2 });
    expect(JSON.parse(await readFile(join(dir, "receipt.json"), "utf8")).files[0].content).toBe("previous bytes");
  });

  it("never calls a refused or unconfirmed non-empty diff reclaimable", async () => {
    const refused = await copy("attempt-i", { run_id: "run-9", launch_id: "launch-9", diff: { launch_id: "launch-9", diff: "+only here", truncated: false }, files: null });
    const truncated = await copy("attempt-j", { run_id: "run-10", launch_id: "launch-10", diff: { launch_id: "launch-10", diff: "+big", truncated: false }, files: null });
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadDiff: async (_url, _token, runId) => {
        if (runId === "run-9") throw attemptEnded();
        return { artifact_id: "d", diff_state: "truncated" };
      } });
    expect(result).toMatchObject({ refused: 2, delivered: 0 });
    expect(await verdictOf(refused)).toMatchObject({ state: "refused", reasons: ["attempt_ended"], pending_diff: true, output_files: 0, reclaimable: false });
    expect(await verdictOf(truncated)).toMatchObject({ state: "unconfirmed", pending_diff: true, reclaimable: false });
    expect(JSON.parse(await readFile(join(refused, "receipt.json"), "utf8")).diff.diff).toBe("+only here");
  });

  it("records a refusal, keeps the only copy of the outputs and does not retry it again", async () => {
    const withFiles = await copy("attempt-b", { run_id: "run-2", launch_id: "launch-2", diff: null, files: [] }, { "result.txt": "only copy" });
    let calls = 0;
    const refuse = async () => { calls += 1; throw attemptEnded(); };
    const first = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER, uploadDiff: refuse, uploadOutputs: refuse });
    expect(first, logs.join("\n")).toMatchObject({ delivered: 0, refused: 1, transient: 0 });
    expect(await readFile(join(withFiles, "outputs", "result.txt"), "utf8")).toBe("only copy");
    expect(await verdictOf(withFiles)).toMatchObject({ state: "refused", reasons: ["attempt_ended"], pending_files: ["result.txt"], output_files: 1, reclaimable: false });
    const callsAfterFirst = calls;
    // Kept, not removed by a verdict or by age, and not sent again.
    const second = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: () => Date.now() + 365 * 86_400_000, uploadDiff: refuse, uploadOutputs: refuse });
    expect(second).toMatchObject({ delivered: 0, refused: 0, skipped: 1 });
    expect(calls).toBe(callsAfterFirst);
    expect(existsSync(withFiles)).toBe(true);
  });

  it("removes a copy with no diff text and no file without sending anything", async () => {
    const empty = await copy("attempt-c", { run_id: "run-3", launch_id: "launch-3", diff: { launch_id: "launch-3", diff: "", truncated: false, git_after: { branch: "main", head: "h" } }, files: [] }, {});
    const noDir = await copy("attempt-k", { run_id: "run-11", launch_id: "launch-11", diff: null, files: [] });
    let calls = 0;
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadDiff: async () => { calls += 1; throw attemptEnded(); }, uploadOutputs: async () => { calls += 1; throw attemptEnded(); } });
    expect(result).toMatchObject({ empty: 2, refused: 0, delivered: 0 });
    expect(calls).toBe(0);
    expect(existsSync(empty) || existsSync(noDir)).toBe(false);
  });

  it("judges a verdict written before receipts again: removes an empty copy and keeps a non-empty diff as unreclaimable", async () => {
    const empty = await copy("attempt-l", { run_id: "run-12", launch_id: "launch-12", diff: null, files: [] }, {});
    await writeFile(join(empty, "verdict.json"), JSON.stringify({ state: "refused", reasons: ["attempt_ended"], output_files: 0, reclaimable: true }));
    const diffOnly = await copy("attempt-m", { run_id: "run-13", launch_id: "launch-13", diff: { launch_id: "launch-13", diff: "+x", truncated: false }, files: null });
    await writeFile(join(diffOnly, "verdict.json"), JSON.stringify({ state: "refused", reasons: ["attempt_superseded"], output_files: 0, reclaimable: true }));
    let calls = 0;
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadDiff: async () => { calls += 1; return storesDiff(); }, uploadOutputs: async () => { calls += 1; return null; } });
    expect(result).toMatchObject({ empty: 1, rejudged: 1 });
    expect(calls).toBe(0);
    expect(existsSync(empty)).toBe(false);
    expect(await verdictOf(diffOnly)).toMatchObject({ version: 2, state: "refused", reasons: ["attempt_superseded"], pending_diff: true, reclaimable: false });
    const again = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER });
    expect(again).toMatchObject({ skipped: 1, rejudged: 0 });
  });

  it("leaves a copy untouched when the control plane is unreachable and delivers it on a later pass", async () => {
    const dir = await copy("attempt-d", { run_id: "run-4", launch_id: "launch-4", diff: null, files: [] }, { "a.txt": "a" });
    const offline = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER,
      uploadOutputs: async () => { throw new Error("Could not reach the control plane"); } });
    expect(offline).toMatchObject({ transient: 1, delivered: 0 });
    expect(existsSync(join(dir, "verdict.json"))).toBe(false);
    expect(await readFile(join(dir, "outputs", "a.txt"), "utf8")).toBe("a");
    const online = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER, uploadOutputs: keepsAll });
    expect(online).toMatchObject({ delivered: 1 });
    expect(existsSync(dir)).toBe(false);
  });

  it("leaves a copy unjudged when the control plane refuses an outdated daemon's upload, so the updated daemon delivers it", async () => {
    // After migration 0034 the upload routes answer 403 daemon_outdated to a Host
    // below the version floor: a replay already in flight must not judge or remove anything.
    const dir = await copy("attempt-o", { run_id: "run-15", launch_id: "launch-15", diff: { launch_id: "launch-15", diff: "+x", truncated: false }, files: [] }, { "a.txt": "a" });
    const outdated = async () => { throw new ApiError(403, "rainver-host 0.4.10 is older than the required 0.4.11", "daemon_outdated"); };
    const refused = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER, uploadDiff: outdated, uploadOutputs: outdated });
    expect(refused).toMatchObject({ transient: 1, refused: 0, delivered: 0 });
    expect(existsSync(join(dir, "verdict.json"))).toBe(false);
    expect(await readFile(join(dir, "outputs", "a.txt"), "utf8")).toBe("a");
    const updated = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER, uploadDiff: storesDiff, uploadOutputs: keepsAll });
    expect(updated).toMatchObject({ delivered: 1 });
  });

  it("judges a copy a proxy finds too large by its status, though the answer is a page, and leaves one behind a failing proxy", async () => {
    const dir = await copy("attempt-p", { run_id: "run-16", launch_id: "launch-16", diff: { launch_id: "launch-16", diff: "+x", truncated: false }, files: null });
    let status = 502;
    const server = createServer((request, response) => {
      request.resume().on("end", () => {
        response.writeHead(status, { "content-type": "text/html" });
        response.end("<html>\r\n<head><title>nginx</title></head></html>");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const pass = () => retryDeliveryRecovery({ serverUrl: `http://127.0.0.1:${address.port}`, token: "t", log, root, now: LATER });
      expect(await pass()).toMatchObject({ transient: 1, refused: 0 });
      expect(existsSync(join(dir, "verdict.json"))).toBe(false);
      status = 413;
      expect(await pass()).toMatchObject({ transient: 0, refused: 1 });
      expect(await verdictOf(dir)).toMatchObject({ state: "refused", reasons: ["http_413"], pending_diff: true });
    } finally {
      server.close();
    }
  });

  it("does not read the receipt of a judged copy again", async () => {
    const dir = await copy("attempt-j", {});
    await writeFile(join(dir, "receipt.json"), "not JSON: reading it would leave the copy to retry");
    await writeFile(join(dir, "verdict.json"), JSON.stringify({ version: 2, state: "refused" }));
    expect(await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, now: LATER })).toMatchObject({ skipped: 1, transient: 0 });
  });

  it("does not touch a copy a Run's exit may still be writing", async () => {
    const dir = await copy("attempt-e", { run_id: "run-5", launch_id: "launch-5", diff: null, files: [] }, { "a.txt": "a" });
    const recent = new Date();
    await utimes(join(dir, "receipt.json"), recent, recent);
    let calls = 0;
    const result = await retryDeliveryRecovery({ serverUrl: "s", token: "t", log, root, uploadOutputs: async () => { calls += 1; return null; } });
    expect(result).toMatchObject({ skipped: 1, delivered: 0 });
    expect(calls).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });
});
