import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectMediaType, servedType, TextCheck } from "../src/modules/files/contentTypes.js";
import { contentDisposition } from "../src/modules/files/serving.js";
import { LocalFileObjectStore } from "../src/modules/files/store/localObjectStore.js";
import { ObjectLimitError, ObjectMissingError, StoreUnavailableError, type ObjectKey } from "../src/modules/files/store/objectStore.js";

async function* parts(...chunks: (string | Buffer | Error)[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    if (chunk instanceof Error) throw chunk;
    yield Buffer.from(chunk);
  }
}

describe("local object store", () => {
  let home: string, store: LocalFileObjectStore, root: string;
  const key: ObjectKey = { bucket: "files", key: "space/object" };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "rainver-store-"));
    root = join(home, "storage", "files");
    store = new LocalFileObjectStore({ rainverHome: home, artifactStorageRoot: join(home, "storage", "artifacts") });
    await store.createBucket("files");
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  const content = async () => (await readFile(join(root, key.key))).toString();
  const read = async (start: number, end: number) => {
    const chunks: Buffer[] = [];
    for await (const chunk of await store.openRange(key, start, end)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString();
  };

  it("appends behind an offset and cuts off whatever an earlier attempt left there", async () => {
    expect(await store.append(key, 0, parts("hello ", "world, and a tail nobody acknowledged"), 100)).toBe(43);
    expect(await store.append(key, 6, parts("there"), 100)).toBe(11);
    expect(await content()).toBe("hello there");
    expect(await read(6, 10)).toBe("there");
    expect(await store.stat(key)).toEqual({ size: 11 });
  });

  it("refuses more than the limit, never fills a gap, and passes on a failure of the source", async () => {
    await store.append(key, 0, parts("abc"), 3);
    await expect(store.append(key, 3, parts("de", "fg"), 3)).rejects.toBeInstanceOf(ObjectLimitError);
    await truncate(join(root, key.key), 2);
    await expect(store.append(key, 3, parts("d"), 10)).rejects.toBeInstanceOf(ObjectMissingError);
    expect(await content()).toBe("ab");
    await expect(store.append(key, 2, parts("c", new Error("source")), 10)).rejects.toThrow("source");
    await expect(store.openRange(key, 0, 50)).rejects.toBeInstanceOf(ObjectMissingError);
  });

  it("follows no link, neither to an object nor through its directory, and leaves no bucket", async () => {
    const outside = join(home, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "object"), "secret");
    await symlink(outside, join(root, "space"));
    expect(await store.stat(key)).toBeNull();
    await expect(store.append(key, 0, parts("x"), 10)).rejects.toBeInstanceOf(ObjectMissingError);
    await mkdir(join(root, "real"));
    await symlink(join(outside, "object"), join(root, "real", "object"));
    await expect(store.openRange({ bucket: "files", key: "real/object" }, 0, 1)).rejects.toBeInstanceOf(ObjectMissingError);
    await expect(store.stat({ bucket: "files", key: "../../outside/object" })).rejects.toThrow("Invalid object key");
    expect((await readFile(join(outside, "object"))).toString()).toBe("secret");
  });

  it("creates and deletes nothing behind a linked directory", async () => {
    const outside = join(home, "outside");
    await mkdir(join(outside, "deep"), { recursive: true });
    await writeFile(join(outside, "object"), "secret");
    await writeFile(join(outside, "deep", "object"), "secret");
    await symlink(outside, join(root, "space"));
    for (const name of ["space/object", "space/deep/object"]) {
      await expect(store.remove({ bucket: "files", key: name })).rejects.toBeInstanceOf(ObjectMissingError);
    }
    await expect(store.append({ bucket: "files", key: "space/new/deeper/object" }, 0, parts("x"), 10)).rejects.toBeInstanceOf(ObjectMissingError);
    expect((await readdir(outside, { recursive: true })).sort()).toEqual(["deep", "deep/object", "object"]);
    await symlink(join(home, "nowhere"), join(root, "dangling"));
    await symlink(join(root, "circle"), join(root, "circle"));
    for (const name of ["dangling/new/object", "dangling/object", "circle/new/object", "circle/object"]) {
      await expect(store.append({ bucket: "files", key: name }, 0, parts("x"), 10)).rejects.toBeInstanceOf(ObjectMissingError);
    }
    await expect(store.remove({ bucket: "files", key: "circle/object" })).rejects.toBeInstanceOf(ObjectMissingError);
    expect(await readdir(home)).not.toContain("nowhere");

    const nested: ObjectKey = { bucket: "files", key: "a/b/c/object" };
    expect(await store.append(nested, 0, parts("abc"), 10)).toBe(3);
    await store.remove(nested);
    expect(await store.stat(nested)).toBeNull();
    await store.remove({ bucket: "files", key: "never/there" });
  });

  it("makes a directory durable that another request has just created", async () => {
    await store.append(key, 0, parts("abc"), 3);
    const probe = await open(root), handles = Object.getPrototypeOf(probe) as typeof probe, { ino } = await probe.stat();
    await probe.close();
    const sync = handles.sync, synced: number[] = [];
    vi.spyOn(handles, "sync").mockImplementation(async function (this: typeof probe) {
      synced.push((await this.stat()).ino);
      return sync.call(this);
    });
    try {
      await store.append({ bucket: "files", key: "space/other" }, 0, parts("abc"), 3);
    } finally {
      vi.restoreAllMocks();
    }
    expect(synced).toContain(ino);
  });

  it("closes an object it cannot examine", async () => {
    await store.append(key, 0, parts("abc"), 3);
    const probe = await open(join(root, key.key)), handles = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const examine = handles.stat;
    for (const [failing, work] of [[1, () => store.stat(key)], [2, () => store.openRange(key, 0, 1)]] as const) {
      let asked = 0, handle = probe;
      vi.spyOn(handles, "stat").mockImplementation(async function (this: typeof probe) {
        handle = this;
        if (++asked === failing) throw new Error("no answer from the disk");
        return examine.call(this);
      } as never);
      try {
        await expect(work()).rejects.toThrow("no answer from the disk");
      } finally {
        vi.restoreAllMocks();
      }
      expect(handle).not.toBe(probe);
      expect(handle.fd).toBe(-1);
    }
  });

  it("lists its objects with their age, and neither its marker nor a link", async () => {
    await store.append(key, 0, parts("abc"), 3);
    await store.append({ bucket: "files", key: "space/deeper/object" }, 0, parts("abc"), 3);
    await writeFile(join(home, "outside"), "x");
    await symlink(join(home, "outside"), join(root, "space", "linked"));
    await symlink(home, join(root, "elsewhere"));
    const found: { key: string; writtenAt: Date }[] = [];
    for await (const object of store.list("files")) found.push(object);
    expect(found.map((object) => object.key).sort()).toEqual(["space/deeper/object", "space/object"]);
    for (const { writtenAt } of found) expect(Math.abs(Date.now() - writtenAt.getTime())).toBeLessThan(60_000);
    await rm(join(root, ".rainver-file-store"));
    await expect(store.list("files")[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(StoreUnavailableError);
  });

  it("does nothing without the bucket's marker", async () => {
    await store.append(key, 0, parts("abc"), 3);
    await rm(join(root, ".rainver-file-store"));
    for (const work of [() => store.stat(key), () => store.remove(key), () => store.append(key, 0, parts("x"), 1), () => store.openRange(key, 0, 1)]) {
      await expect(work()).rejects.toBeInstanceOf(StoreUnavailableError);
    }
    expect(await store.bucketReady("files")).toBe(false);
    expect(await content()).toBe("abc");
    await store.createBucket("files");
    await store.remove(key);
    await store.remove(key);
    await expect(stat(join(root, key.key))).rejects.toThrow("ENOENT");
  });
});

describe("file types", () => {
  const typeOf = (bytes: Buffer) => {
    const text = new TextCheck();
    text.update(bytes);
    return detectMediaType(bytes.subarray(0, 4100), text.isText({ complete: true }));
  };
  const box = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}\0\0\0\0${brand}mif1`), Buffer.alloc(64)]);
  const ebml = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]), Buffer.from("webm"), Buffer.alloc(64)]);
  const ogg = (codec: Buffer) => Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24), codec, Buffer.alloc(64)]);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

  it.each([
    ["PDF", Buffer.from("%PDF-1.7\n\0"), "application/pdf"],
    ["PDF after leading junk", Buffer.from("\0junk\n%PDF-1.7\n"), "application/pdf"],
    ["PNG", png, "image/png"],
    ["JPEG", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]), "image/jpeg"],
    ["GIF", Buffer.from("GIF89a\x01\0\x01\0"), "image/gif"],
    ["WebP", Buffer.from("RIFF\x24\0\0\0WEBPVP8 \0\0\0\0"), "image/webp"],
    ["AVIF", box("avif"), "image/avif"],
    ["MP3", Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x44]), Buffer.alloc(500)]), "audio/mpeg"],
    ["WAV", Buffer.from("RIFF\x24\0\0\0WAVEfmt \x10\0\0\0"), "audio/wav"],
    ["FLAC", Buffer.from("fLaC\0\0\0\x22"), "audio/flac"],
    ["Ogg audio", ogg(Buffer.from("OpusHead")), "audio/ogg"],
    ["M4A", box("M4A "), "audio/x-m4a"],
    ["MP4", box("isom"), "video/mp4"],
    ["WebM", ebml, "video/webm"],
    ["Ogg video", ogg(Buffer.from([0x80, 0x74, 0x68, 0x65, 0x6f, 0x72, 0x61])), "video/ogg"],
  ])("serves %s as itself", async (_name, bytes, type) => {
    expect(await typeOf(bytes)).toBe(type);
    expect(servedType(type)).toEqual({ contentType: type, inline: true });
  });

  it.each([
    ["HTML", "<!doctype html><script>alert(1)</script>"],
    ["SVG", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ["SVG behind an XML declaration", '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'],
    ["XHTML", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"/>'],
    ["source code", "export const x = 1;\n\tx;\r\n"],
    ["Chinese text with a byte order mark", "\ufeff你好，世界\n"],
  ])("serves %s as plain text only", async (_name, text) => {
    expect(await typeOf(Buffer.from(text))).toBe("text/plain");
    expect(servedType("text/plain")).toEqual({ contentType: "text/plain; charset=utf-8", inline: true });
  });

  it.each([
    ["UTF-16 XML", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<?xml version="1.0"?><svg/>', "utf16le")])],
    ["markup with a control byte", Buffer.from("<html>\x01<script>alert(1)</script>")],
    ["XML with a control byte", Buffer.from('<?xml version="1.0"?><svg>\x1b</svg>')],
    ["markup that is not UTF-8", Buffer.from("<html>\xe9</html>", "latin1")],
    ["text that ends inside a character", Buffer.from("你好").subarray(0, 5)],
    ["a zip archive", Buffer.from("PK\x03\x04\x14\0\0\0")],
    ["an executable", Buffer.from("\x7fELF\x02\x01\x01")],
    ["unknown bytes", Buffer.from([1, 2, 3, 4])],
  ])("offers %s as a download without a type", async (_name, bytes) => {
    expect(servedType(await typeOf(bytes))).toEqual({ contentType: "application/octet-stream", inline: false });
  });

  it("follows text across chunk borders and accepts a cut character only in a sample", () => {
    const bytes = Buffer.from("a你");
    const text = new TextCheck();
    text.update(bytes.subarray(0, 2));
    expect(text.isText({ complete: false })).toBe(true);
    text.update(bytes.subarray(2));
    expect(text.isText({ complete: true })).toBe(true);
  });

  it("names a file without control characters, quotes or path separators", () => {
    expect(contentDisposition("attachment", "a\r\nX: \"y\"/../b\\c.pdf"))
      .toBe(`attachment; filename="a__X: _y__.._b_c.pdf"; filename*=UTF-8''a__X%3A%20_y__.._b_c.pdf`);
    expect(contentDisposition("inline", "论文 (1).pdf"))
      .toBe(`inline; filename="__ (1).pdf"; filename*=UTF-8''%E8%AE%BA%E6%96%87%20%281%29.pdf`);
    expect(contentDisposition("inline", "bad\ud800.pdf")).toContain("bad_.pdf");
  });
});
