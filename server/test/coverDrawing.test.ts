import { spawnSync } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COVER_LIMITS, coverInvocation, drawCover, type CoverInvocation } from "../src/modules/files/coverDrawing.js";
import { blankPdf, chinesePdf, encryptedPdf, hugePicturePdf, pagePdf, reachingPdf, tallPdf } from "./support/pagePdf.js";

/** The process that draws covers, started as the server starts it. */
let directory: string;
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "rainver-cover-")); });
afterAll(() => rm(directory, { recursive: true, force: true }));

async function draw(bytes: Buffer, limits = COVER_LIMITS, signal = new AbortController().signal, invocation?: CoverInvocation) {
  const path = join(directory, "input.pdf");
  await writeFile(path, bytes);
  const file = await open(path, "r");
  try {
    return await drawCover(file, signal, limits, invocation);
  } finally {
    await file.close();
  }
}

describe.sequential("the cover process", () => {
  it("draws page 1 at one width, and of a very high page only the top", async () => {
    const picture = await draw(pagePdf());
    expect(picture).toMatchObject({ width: 320, height: 453 });
    expect(picture!.bytes.toString("latin1", 8, 12)).toBe("WEBP");
    expect(await draw(tallPdf())).toMatchObject({ width: 320, height: 1280 });
  });

  it.each([
    ["is no PDF", Buffer.from("no PDF at all")],
    ["is a header and nothing else", Buffer.from("%PDF-1.7\n")],
    ["asks for a password", encryptedPdf()],
    ["shows nothing on its first page", blankPdf()],
    ["has text whose font cannot be loaded, beside a drawing", chinesePdf({ named: true })],
  ])("has no picture for a file that %s", async (_what, bytes) => {
    expect(await draw(bytes)).toBeNull();
  });

  it("ends when the file needs more memory than it may have", async () => {
    // The same picture is drawn when it fits, so it is the memory that ends the larger one.
    const limits = { ...COVER_LIMITS, memoryBytes: 1024 * 1024 * 1024 };
    expect(await draw(hugePicturePdf(2_000), limits)).toMatchObject({ width: 320 });
    expect(await draw(hugePicturePdf(30_000), limits)).toBeNull();
  }, 60_000);

  it("ends at its time limit, and at once when its job is stopped", async () => {
    const slow = hugePicturePdf(12_000), started = performance.now();
    expect(await draw(slow, { ...COVER_LIMITS, wallMs: 100 })).toBeNull();
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 100);
    await expect(draw(slow, COVER_LIMITS, stop.signal)).rejects.toThrow("stopped");
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 60_000);

  it("has only what the file itself holds, whatever the file asks for", async () => {
    let calls = 0;
    const listener = createServer((socket) => { calls += 1; socket.destroy(); });
    await new Promise<void>((resolve) => { listener.listen(0, "127.0.0.1", resolve); });
    try {
      const address = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/more`, more = join(directory, "more"), said = join(directory, "said.json");
      await writeFile(more, "0.9 0.6 0.1 rg 0 0 500 500 re f");
      const { command, args, env } = coverInvocation(), watch = fileURLToPath(new URL("./support/watchedProcess.mjs", import.meta.url));
      // Nothing may make code of a string either.
      const watched = [...args.slice(0, -1), `--import=${watch}`, "--disallow-code-generation-from-strings"];
      const seen = async () => JSON.parse(await readFile(said, "utf8")) as string[];

      const drawing = { command, args: [...watched, args.at(-1)!], env: { ...env, SAID: said } };
      expect(await draw(pagePdf(), COVER_LIMITS, undefined, drawing)).not.toBeNull();
      // What the program needs to start: the canvas package looks up which C library the system has.
      const plain = await seen();
      expect(plain.filter((what) => !/^(readFileSync \/usr\/bin\/ldd|readSync)/.test(what))).toEqual([]);
      expect(await draw(reachingPdf(address, more), COVER_LIMITS, undefined, drawing)).toMatchObject({ width: 320, height: 453 });
      expect(await seen()).toEqual(plain);
      expect(calls).toBe(0);

      // The same watch does see a process that reads the file and calls the address.
      const reach = `fs.readFileSync(${JSON.stringify(more)}); fetch(${JSON.stringify(address)}).catch(() => {}); setTimeout(() => process.exit(), 300)`;
      spawnSync(command, [...watched, "-e", reach], { env: { ...env, SAID: said } });
      expect(await seen()).toEqual(expect.arrayContaining([`readFileSync ${more}`, `fetch ${address}`]));
    } finally {
      listener.close();
    }
  });

  describe("an answer that is not the picture it says", () => {
    let real: Buffer;
    beforeAll(async () => {
      const picture = await draw(pagePdf()), size = Buffer.alloc(4);
      size.writeUInt16BE(picture!.width, 0);
      size.writeUInt16BE(picture!.height, 2);
      real = Buffer.concat([size, picture!.bytes]);
    });
    const says = async (answer: Buffer) => {
      const path = join(directory, "answer");
      await writeFile(path, answer);
      return draw(pagePdf(), COVER_LIMITS, undefined, { command: "cat", args: [path], env: { PATH: process.env.PATH! } });
    };
    /** The real answer with the size it says, in front, in the header (VP8X) and in the picture (VP8), changed. */
    const sized = (front: [number, number] | null, header: [number, number] | null, frame: [number, number] | null) => {
      const answer = Buffer.from(real), extended = answer.indexOf("VP8X") + 12, lossy = answer.indexOf("VP8 ") + 14;
      if (front) { answer.writeUInt16BE(front[0], 0); answer.writeUInt16BE(front[1], 2); }
      if (header) { answer.writeUIntLE(header[0] - 1, extended, 3); answer.writeUIntLE(header[1] - 1, extended + 3, 3); }
      if (frame) { answer.writeUInt16LE(frame[0], lossy); answer.writeUInt16LE(frame[1], lossy + 2); }
      return answer;
    };
    /** The real answer with other parts: each its kind and bytes. The size in front stays, and the length is stated anew. */
    const parts = (...all: [string, Buffer, padding?: number][]) => {
      const body = Buffer.concat(all.flatMap(([kind, bytes, padding = 0]) => {
        const head = Buffer.alloc(8, kind, "latin1");
        head.writeUInt32LE(bytes.length, 4);
        return [head, bytes, Buffer.alloc(bytes.length % 2, padding)];
      })), head = Buffer.from("RIFF    WEBP");
      head.writeUInt32LE(body.length + 4, 4);
      return Buffer.concat([real.subarray(0, 4), head, body]);
    };
    const held = (kind: string) => { const at = real.indexOf(kind); return Buffer.from(real.subarray(at + 8, at + 8 + real.readUInt32LE(at + 4))); };
    /** The real header with these flags, or changed in another way, and the real frame changed. */
    const header = (flags: number, change?: (bytes: Buffer) => void) => { const bytes = held("VP8X"); bytes[0] = flags; change?.(bytes); return bytes; };
    const frame = (change?: (bytes: Buffer) => void) => { const bytes = held("VP8 "); change?.(bytes); return bytes; };
    const PROFILE = 0x20, ALPHA = 0x10, some = Buffer.from("some"), odd = Buffer.from("odd");
    const changed = (change: (answer: Buffer) => void) => { const answer = Buffer.from(real); change(answer); return answer; };

    it("is taken when all of it agrees", async () => {
      expect(await says(real)).toMatchObject({ width: 320, height: 453 });
      expect(await says(sized([4_096, 9], [4_096, 9], [4_096, 9]))).toMatchObject({ width: 4_096, height: 9 });
      for (const answer of [
        parts(["VP8 ", frame()]), parts(["VP8X", header(0)], ["VP8 ", frame()]), parts(["VP8X", header(ALPHA)], ["ALPH", odd], ["VP8 ", frame()]),
        parts(["VP8X", header(PROFILE | ALPHA)], ["ICCP", odd], ["ALPH", some], ["VP8 ", frame()]),
      ]) expect(await says(answer)).toMatchObject({ width: 320, height: 453, bytes: answer.subarray(4) });
    });

    it("is put together again, however small the pieces are that it comes in", async () => {
      const path = join(directory, "pieces");
      await writeFile(path, real);
      const script = `const all = require("fs").readFileSync(${JSON.stringify(path)}); let at = 0;
        (function write() { if (at < all.length) process.stdout.write(all.subarray(at, at += 7), write); })()`;
      expect((await draw(pagePdf(), COVER_LIMITS, undefined, { command: process.execPath, args: ["-e", script], env: {} }))!.bytes.equals(real.subarray(4))).toBe(true);
    });

    it.each<[string, () => Buffer]>([
      ["is nothing", () => Buffer.alloc(0)],
      ["is only a size", () => real.subarray(0, 4)],
      ["is another kind of file", () => Buffer.concat([real.subarray(0, 4), Buffer.from("<html>".repeat(20))])],
      ["is a RIFF of another kind", () => changed((answer) => answer.write("WAVE", 12, "latin1"))],
      ["ends early", () => real.subarray(0, -1)],
      ["goes on after its end", () => Buffer.concat([real, Buffer.from("more")])],
      ["states another length", () => changed((answer) => answer.writeUInt32LE(real.length, 8))],
      ["has a part that is longer than the file", () => changed((answer) => answer.writeUInt32LE(0x7fffffff, answer.indexOf("VP8 ") + 4))],
      ["has parts that move", () => changed((answer) => answer.write("ANMF", answer.indexOf("ICCP"), "latin1"))],
      ["holds no picture", () => changed((answer) => answer.write("ALPH", answer.indexOf("VP8 "), "latin1"))],
      ["is larger than it says", () => sized(null, [4_000, 4_000], [4_000, 4_000])],
      ["holds a larger picture than its header states", () => sized(null, null, [16_000, 16_000])],
      ["has a larger header than its picture", () => sized(null, [16_000, 16_000], null)],
      ["is wider than a cover may be", () => sized([4_097, 9], [4_097, 9], [4_097, 9])],
      ["has no width", () => sized([0, 453], null, [0, 453])],
      ["has a colour profile without a header", () => parts(["ICCP", some], ["VP8 ", frame()])],
      ["has a colour profile that its header does not name", () => parts(["VP8X", header(0)], ["ICCP", some], ["VP8 ", frame()])],
      ["lacks the colour profile that its header names", () => parts(["VP8X", header(PROFILE)], ["VP8 ", frame()])],
      ["has two colour profiles", () => parts(["VP8X", header(PROFILE)], ["ICCP", some], ["ICCP", some], ["VP8 ", frame()])],
      ["has transparency that its header does not name", () => parts(["VP8X", header(PROFILE)], ["ICCP", some], ["ALPH", some], ["VP8 ", frame()])],
      ["has its parts in another order", () => parts(["VP8X", header(PROFILE | ALPHA)], ["ALPH", some], ["ICCP", some], ["VP8 ", frame()])],
      ["has its header last", () => parts(["VP8 ", frame()], ["VP8X", header(0)])],
      ["has two headers", () => parts(["VP8X", header(0)], ["VP8X", header(0)], ["VP8 ", frame()])],
      ["has two pictures", () => parts(["VP8X", header(0)], ["VP8 ", frame()], ["VP8 ", frame()])],
      ["has a part after its picture", () => parts(["VP8X", header(PROFILE)], ["VP8 ", frame()], ["ICCP", some])],
      ["says that it moves", () => parts(["VP8X", header(0x02)], ["VP8 ", frame()])],
      ["says that it has more to tell", () => parts(["VP8X", header(0x08)], ["VP8 ", frame()])],
      ["uses a flag that is reserved", () => parts(["VP8X", header(0x01)], ["VP8 ", frame()])],
      ["uses header bytes that are reserved", () => parts(["VP8X", header(0, (bytes) => { bytes[2] = 1; })], ["VP8 ", frame()])],
      ["has a header of another length", () => parts(["VP8X", Buffer.concat([header(0), some])], ["VP8 ", frame()])],
      ["fills up an odd part with something", () => parts(["VP8X", header(PROFILE)], ["ICCP", odd, 1], ["VP8 ", frame()])],
      ["is a change to an earlier picture", () => parts(["VP8 ", frame((bytes) => { bytes[0]! |= 1; })])],
      ["is a picture that is not to be shown", () => parts(["VP8 ", frame((bytes) => { bytes[0]! &= ~0x10; })])],
      ["wishes to be scaled", () => parts(["VP8 ", frame((bytes) => { bytes[7]! |= 0x40; })])],
    ])("is no picture when it %s", async (_what, answer) => {
      expect(await says(answer())).toBeNull();
    });
  });

  it("cuts off a process that writes for ever, or waits for ever, and says when it cannot be started", async () => {
    const as = (script: string): CoverInvocation => ({ command: process.execPath, args: ["-e", script], env: {} });
    const started = performance.now(), before = process.memoryUsage().arrayBuffers;
    expect(await draw(pagePdf(), COVER_LIMITS, undefined, as("const more = Buffer.alloc(65536); (function write() { process.stdout.write(more, write); })()"))).toBeNull();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(64 * 1024 * 1024);
    expect(await draw(pagePdf(), { ...COVER_LIMITS, wallMs: 300 }, undefined, as("setInterval(() => {}, 1000)"))).toBeNull();
    expect(performance.now() - started).toBeLessThan(COVER_LIMITS.wallMs);
    // Without `prlimit` nothing is drawn, not even without limits.
    await expect(draw(pagePdf(), COVER_LIMITS, undefined, { ...coverInvocation(), env: { PATH: directory } })).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("knows nothing of the server but where programs and temporary files are", () => {
    const secrets = { SERVER_DATABASE_URL: "postgres://user:secret@db/rainver", RAINVER_HOME: "/srv/rainver", ARTIFACT_STORAGE_ROOT: "/srv/artifacts", ANTHROPIC_API_KEY: "sk", NODE_OPTIONS: "--require=/x.js" };
    const { command, args, env } = coverInvocation({ PATH: process.env.PATH, HOME: "/home/node", LANG: "C.UTF-8", TMPDIR: "/tmp", ...secrets });
    expect(env).toEqual({ PATH: process.env.PATH, HOME: "/home/node", LANG: "C.UTF-8", TMPDIR: "/tmp" });
    expect(args.join(" ")).not.toMatch(/\/srv\/|secret/);
    // What such a process really sees, and the limits the system holds it to.
    const seen = spawnSync(command, [...args.slice(0, -1), "-e", "console.log(JSON.stringify([process.env, require('fs').readFileSync('/proc/self/limits', 'utf8')]))"], { env, encoding: "utf8" });
    const [environment, limits] = JSON.parse(seen.stdout) as [Record<string, string>, string];
    expect(environment).toEqual(env);
    expect(limits).toMatch(new RegExp(`Max data size +${COVER_LIMITS.memoryBytes} `));
    expect(limits).toMatch(/Max cpu time +60 /);
    expect(limits).toMatch(/Max core file size +0 /);
  });
});
