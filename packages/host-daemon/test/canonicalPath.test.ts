import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assertReadOnlyBinds, canonicalPath, workspacePathLeaseKeys } from "../src/readOnlyWorkspace.js";

let root: string;
const at = (path: string) => `${root}/${path}`;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "rainver-path-")));
  for (const path of ["real/sub", "real/repo", "repo", "writable"]) mkdirSync(at(path), { recursive: true });
  writeFileSync(at("file"), "");
  for (const [link, target] of Object.entries({
    mid: "real/sub", up: "mid/../repo", "up-again": "up/../sub", dangling: "real/made-later", "dangling-up": "mid/../made-later",
    nowhere: "absent/../repo", loop: "loop", "through-file": "file/../repo",
  })) symlinkSync(target, at(link));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  ["up", "real/repo"], ["up-again", "real/sub"], ["mid/../repo", "real/repo"], ["up/", "real/repo"],
  // Not there yet: each keeps its name below the directory it would be made in.
  ["absent/a/b", "absent/a/b"], ["up/a/b", "real/repo/a/b"], ["mid/../a", "real/a"],
  ["dangling", "real/made-later"], ["dangling/", "real/made-later"], ["dangling/a", "real/made-later/a"], ["dangling-up", "real/made-later"],
])("finds %s where the system does", (path, found) => {
  expect(canonicalPath(at(path))).toBe(at(found));
});

it.each([["nowhere", "ENOENT"], ["nowhere/a", "ENOENT"], ["absent/../repo", "ENOENT"], ["dangling/../repo", "ENOENT"], ["loop", "ELOOP"], ["through-file", "ENOTDIR"]])("does not take %s for another directory", (path, code) => {
  expect(() => canonicalPath(at(path))).toThrow(expect.objectContaining({ code }));
});

it("finds what overlaps by where it is, and nothing in what leads nowhere", () => {
  expect(workspacePathLeaseKeys(at("up"), [at("repo"), at("nowhere"), at("mid/.."), at("up/not-yet")]))
    .toEqual(["real/repo", "real", "real/repo/not-yet"].map((path) => `workspace-path:${at(path)}`));
});

it("refuses a writable directory with a link to what is only to be read, by where it leads", () => {
  const check = (target: string) => {
    rmSync(at("writable/link"), { force: true });
    symlinkSync(target, at("writable/link"));
    return () => assertReadOnlyBinds([at("real/repo")], [{ path: at("writable"), access: "read_write" }]);
  };
  expect(check("../mid/../repo")).toThrow("reaches protected workspace");
  for (const target of ["../repo", "../absent/../real/repo"]) expect(check(target)).not.toThrow();
});
