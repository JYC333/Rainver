import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodePatchFileTransaction,
  __codePatchTestHooks,
  collectWorktreeChanges,
} from "../src/modules/projectFolders/codePatch.js";
import { withCodePatchTarget } from "../src/modules/projectFolders/codePatchTarget.js";

const execFileAsync = promisify(execFile);
const tmpRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tmpRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tmpRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "code-patch-"));
  tmpRoots.push(root);
  return root;
}

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

describe("code patch workspace collection", () => {
  it("reports git command failures as collection errors instead of no changes", async () => {
    const root = await tmpRoot();

    const collected = await collectWorktreeChanges(root, null);

    expect(collected.operations).toEqual([]);
    expect(collected.skipped).toHaveLength(1);
    expect(collected.skipped[0]).toMatchObject({
      path: ".",
      status: expect.any(String),
    });
    expect(collected.skipped[0]!.reason).toContain("git_diff_failed");
  });

  it("hashes a multi-chunk binary preimage, an empty blob and an absent path in the same collection", async () => {
    const root = await tmpRoot();
    await git(root, ["init"]);
    const binary = Buffer.alloc(160_000,255);
    await writeFile(join(root,"bulk.txt"),binary);
    await writeFile(join(root,"empty.txt"),"");
    await git(root,["add","."]);
    await git(root,["-c","user.name=Test","-c","user.email=test@example.com","commit","-m","init"]);
    for (const path of ["bulk.txt","empty.txt","new.txt"]) await writeFile(join(root,path),"new");
    const {operations,skipped}=await collectWorktreeChanges(root,null);
    expect(skipped).toEqual([]);
    expect(operations.map(op=>[op.path,op.preimage_exists,op.preimage_sha256])).toEqual([
      ["bulk.txt",true,createHash("sha256").update(binary).digest("hex")],["empty.txt",true,sha256("")],["new.txt",false,null],
    ]);
  });

  it("collects skipped changes as structured entries", async () => {
    const root = await tmpRoot();
    await git(root, ["init"]);
    await writeFile(join(root, "kept.txt"), "old\n", "utf8");
    await writeFile(join(root, "deleted.txt"), "delete me\n", "utf8");
    await git(root, ["add", "."]);
    await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
    await rm(join(root, "deleted.txt"));
    await writeFile(join(root, "kept.txt"), "new\n", "utf8");

    const collected = await collectWorktreeChanges(root, null);

    expect(collected.operations).toMatchObject([
      {
        type: "replace_file",
        path: "kept.txt",
        content: "new\n",
        preimage_exists: true,
        preimage_sha256: sha256("old\n"),
      },
    ]);
    expect(collected.skipped).toEqual([
      { path: "deleted.txt", status: "D", reason: "deleted" },
    ]);
  });
});

describe("code patch file transaction", () => {
  it("preserves executable permissions through apply and rollback", async () => {
    const root = await tmpRoot();
    await writeFile(join(root, "script.sh"), "old");
    await chmod(join(root, "script.sh"), 0o755);
    const tx = new __codePatchTestHooks.CodePatchFileTransaction(root, false);
    await tx.apply([{ type: "replace_file", path: "script.sh", content: "new", preimage_exists: true, preimage_sha256: sha256("old") }]);
    expect((await stat(join(root, "script.sh"))).mode & 0o777).toBe(0o755);
    await tx.rollback();
    expect(await readFile(join(root, "script.sh"), "utf8")).toBe("old");
    expect((await stat(join(root, "script.sh"))).mode & 0o777).toBe(0o755);
  });
  it("keeps file operations on the opened directory when its path is replaced by a link", async () => {
    const root = await tmpRoot();
    const outside = await tmpRoot();
    await mkdir(join(root, "child"));
    await writeFile(join(root, "child", "file.txt"), "old");
    await writeFile(join(outside, "file.txt"), "outside");
    await withCodePatchTarget(root, "child/file.txt", false, async (target) => {
      await rename(join(root, "child"), join(root, "original"));
      await symlink(outside, join(root, "child"));
      expect((await target.read())?.toString()).toBe("old");
      await target.write("new");
    });
    expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("outside");
    expect(await readFile(join(root, "original", "file.txt"), "utf8")).toBe("new");
  });

  it("refuses to roll back through a parent link planted after apply", async () => {
    const root = await tmpRoot();
    const outside = await tmpRoot();
    await mkdir(join(root, "child"));
    await writeFile(join(root, "child", "file.txt"), "old");
    await writeFile(join(outside, "file.txt"), "outside");
    const tx = new __codePatchTestHooks.CodePatchFileTransaction(root, false);
    await tx.apply([{ type: "replace_file", path: "child/file.txt", content: "new", preimage_exists: true, preimage_sha256: sha256("old") }]);
    await rename(join(root, "child"), join(root, "original"));
    await symlink(outside, join(root, "child"));
    await expect(tx.rollback()).rejects.toMatchObject({ statusCode: 422 });
    expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("outside");
  });

  it("refuses a final-component link without reading or overwriting its referent", async () => {
    const root = await tmpRoot();
    const outside = await tmpRoot();
    await writeFile(join(outside, "file.txt"), "outside");
    await symlink(join(outside, "file.txt"), join(root, "file.txt"));
    await expect(withCodePatchTarget(root, "file.txt", false, (file) => file.read())).rejects.toMatchObject({ statusCode: 422 });
    expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("outside");
  });
  it("rolls back already-written files when a later operation fails", async () => {
    const root = await tmpRoot();
    await writeFile(join(root, "a.txt"), "old a\n", "utf8");
    await writeFile(join(root, "b.txt"), "old b\n", "utf8");
    const tx = new __codePatchTestHooks.CodePatchFileTransaction(root, false);

    await expect(tx.apply([
      {
        type: "replace_file",
        path: "a.txt",
        content: "new a\n",
        preimage_exists: true,
        preimage_sha256: sha256("old a\n"),
      },
      {
        type: "replace_file",
        path: "b.txt",
        content: "new b\n",
        preimage_exists: true,
        preimage_sha256: sha256("stale b\n"),
      },
    ])).rejects.toThrow(/preimage mismatch/);

    await tx.rollback();

    await expect(readFile(join(root, "a.txt"), "utf8")).resolves.toBe("old a\n");
    await expect(readFile(join(root, "b.txt"), "utf8")).resolves.toBe("old b\n");
  });

  it("puts the applied content back when restoring a snapshot fails part way", async () => {
    const root = await tmpRoot();
    await writeFile(join(root, "a.txt"), "new a\n", "utf8");
    await writeFile(join(root, "added.txt"), "added\n", "utf8");
    await writeFile(join(root, "blocker"), "a file where a folder was\n", "utf8");
    const tx = new __codePatchTestHooks.CodePatchFileTransaction(root, false);

    await expect(tx.restore([
      { path: "a.txt", existed: true, content: "old a\n" },
      { path: "added.txt", existed: false, content: null },
      { path: "blocker/b.txt", existed: true, content: "old b\n" },
    ])).rejects.toThrow();

    await tx.rollback();

    await expect(readFile(join(root, "a.txt"), "utf8")).resolves.toBe("new a\n");
    await expect(readFile(join(root, "added.txt"), "utf8")).resolves.toBe("added\n");
  });

  it("refuses to write through a directory link that leaves the Folder", async () => {
    const root = await tmpRoot();
    const outside = await tmpRoot();
    await symlink(outside, join(root, "out"));
    const tx = new __codePatchTestHooks.CodePatchFileTransaction(root, false);
    const newFile = (path: string) => ({
      type: "replace_file" as const, path, content: "planted\n", preimage_exists: false, preimage_sha256: null,
    });

    await expect(tx.apply([newFile("out/config.yaml")])).rejects.toMatchObject({ statusCode: 422 });
    await expect(tx.apply([newFile("out/nested/deeper/config.yaml")])).rejects.toMatchObject({ statusCode: 422 });
    await expect(stat(join(outside, "config.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(outside, "nested"))).rejects.toMatchObject({ code: "ENOENT" });

    // A new file under directories that do not exist yet is still allowed.
    await mkdir(join(root, "src"));
    await tx.apply([newFile("src/new/dir/file.txt")]);
    await expect(readFile(join(root, "src/new/dir/file.txt"), "utf8")).resolves.toBe("planted\n");
  });
});

describe('durable code patch effects',()=>{
 it('preserves binary preimages and replays/compensates without duplicate file writes',async()=>{
  const root=await tmpRoot(),path=join(root,'binary.txt'),original=Buffer.from([0,255,10,128]);await writeFile(path,original);
  const tx=new CodePatchFileTransaction(root,false),operations=[{type:'replace_file' as const,path:'binary.txt',content:'Approved text',preimage_exists:true,preimage_sha256:createHash('sha256').update(original).digest('hex')}];
  const before=await tx.prepare(operations);expect(before[0]!.encoding).toBe('base64');
  const first=await tx.applyPrepared(operations,before),inode=(await stat(path)).ino;
  expect(await tx.applyPrepared(operations,before)).toEqual(first);expect((await stat(path)).ino).toBe(inode);
  await tx.compensatePrepared(operations,before);expect(await readFile(path)).toEqual(original);
  const restored=(await stat(path)).ino;await tx.compensatePrepared(operations,before);expect((await stat(path)).ino).toBe(restored);
 });
 it('keeps sequential replacements of the same path and recovers an intermediate crash boundary',async()=>{
  const root=await tmpRoot(),path=join(root,'sequence.txt');await writeFile(path,'Original');
  const tx=new CodePatchFileTransaction(root,false),operations=[
   {type:'replace_file' as const,path:'sequence.txt',content:'Step one',preimage_exists:true,preimage_sha256:sha256('Original')},
   {type:'replace_file' as const,path:'sequence.txt',content:'Step two',preimage_exists:true,preimage_sha256:sha256('Step one')},
  ];
  const before=await tx.prepare(operations);await writeFile(path,'Step one');
  await tx.applyPrepared(operations,before);expect(await readFile(path,'utf8')).toBe('Step two');
  const inode=(await stat(path)).ino;await tx.applyPrepared(operations,before);expect((await stat(path)).ino).toBe(inode);
  await tx.compensatePrepared(operations,before);expect(await readFile(path,'utf8')).toBe('Original');
 });
 it('refuses compensation over an independent change',async()=>{
  const root=await tmpRoot(),path=join(root,'one.txt');await writeFile(path,'Before');
  const tx=new CodePatchFileTransaction(root,false),operations=[{type:'replace_file' as const,path:'one.txt',content:'After',preimage_exists:true,preimage_sha256:sha256('Before')}];
  const before=await tx.prepare(operations);await tx.applyPrepared(operations,before);await writeFile(path,'Independent edit');
  await expect(tx.compensatePrepared(operations,before)).rejects.toThrow('compensation_conflict');expect(await readFile(path,'utf8')).toBe('Independent edit');
 });
});
