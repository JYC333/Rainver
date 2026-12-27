import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireConfig, saveConfig } from "../src/config.js";
import { handleLaunch, launchLeasePlan } from "../src/execution.js";
import * as readOnlyWorkspace from "../src/readOnlyWorkspace.js";
import { checkLocationRepository } from "../src/taskWorktree.js";
import { executeWorkspaceCommand, prepareExecutionWorkspace } from "../src/executionWorkspace.js";
import { verifyWorkspaceReviewBasis, workspaceReviewLeaseKey, workspaceReviewPaths } from "../src/workspaceReview.js";
import { acquireLocationLeases, releaseLocationLeases } from "../src/locationLease.js";
import { probeReadOnlyWorkspace } from "../src/readOnlyWorkspace.js";
import { taskLeaseKey } from "../src/taskWorktree.js";
import { workspaceWorktreeKey } from "../src/worktreeIdentity.js";

/**
 * A read-only delegated review of an existing execution workspace (ADR 0029
 * `review_commit`): only the exact frozen, clean version is reviewed, under
 * the same lease key every writer of that worktree takes exclusively, and
 * never outside a read-only launch.
 */
let configDir: string, workspaceDir: string;
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

beforeEach(async () => {
  configDir = await realpath(await mkdtemp(join(tmpdir(), "rainver-review-config-")));
  workspaceDir = await realpath(await mkdtemp(join(tmpdir(), "rainver-review-location-")));
  process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  await saveConfig({ server_url: "http://127.0.0.1:9", host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": workspaceDir } });
  git(["init", "-q", "-b", "main"], workspaceDir);
  git(["config", "user.email", "person@example.com"], workspaceDir);
  git(["config", "user.name", "Person"], workspaceDir);
  await writeFile(join(workspaceDir, "README.md"), "hello\n");
  git(["add", "."], workspaceDir);
  git(["commit", "-q", "-m", "initial"], workspaceDir);
});
afterEach(async () => {
  delete process.env.RAINVER_HOST_CONFIG_DIR;
  delete process.env.RAINVER_HOST_BWRAP;
  await rm(configDir, { recursive: true, force: true });
  await rm(workspaceDir, { recursive: true, force: true });
});

async function savedWorkspace() {
  const check = await checkLocationRepository(workspaceDir);
  if (check.kind !== "repository") throw new Error("fixture");
  const ref = { id: randomUUID(), generation: 1 };
  const prepared = await prepareExecutionWorkspace(check.repo, "folder-1", ref, "coordinator-run");
  await writeFile(join(prepared.root, "result.txt"), "work\n");
  const saved = await executeWorkspaceCommand(workspaceDir, { type: "execution_workspace_command", request_id: randomUUID(), operation_id: randomUUID(), action: "checkpoint", retain_branch: true,
    workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: ref }, run_id: "coordinator-run", author: { name: "Agent", email: "agent@example.com" }, message: "save" } as never);
  expect(saved.ok).toBe(true);
  return { ref, commit: saved.commit!, root: prepared.root };
}

describe("workspace review", () => {
  it("accepts only the exact frozen, clean version of the existing worktree", async () => {
    const { ref, commit, root } = await savedWorkspace();
    expect(existsSync(root)).toBe(true);
    const review = { ...ref, review_commit: commit };
    expect(await workspaceReviewPaths(workspaceDir, "folder-1", review)).toEqual({ root, cwd: root });
    for (const cwd_subpath of ["absent", "result.txt"]) await expect(workspaceReviewPaths(workspaceDir, "folder-1", { ...review, cwd_subpath }), cwd_subpath).rejects.toThrow(/^execution_workspace_review_unavailable$/);
    expect(await verifyWorkspaceReviewBasis(workspaceDir, "folder-1", review, join(workspaceDir, ".git"))).toBeNull();
    expect(await verifyWorkspaceReviewBasis(workspaceDir, "folder-1", { ...review, review_commit: "f".repeat(40) }, join(workspaceDir, ".git"))).toBe("execution_workspace_review_basis_moved");
    // Held for another repository than the Location leads to.
    expect(await verifyWorkspaceReviewBasis(workspaceDir, "folder-1", review, join(configDir, ".git"))).toBe("execution_workspace_review_unavailable");
    await writeFile(join(root, "uncommitted.txt"), "edit\n");
    expect(await verifyWorkspaceReviewBasis(workspaceDir, "folder-1", review, join(workspaceDir, ".git"))).toBe("execution_workspace_review_basis_moved");
    // Reviewing never creates a worktree that does not exist.
    const absent = { id: randomUUID(), generation: 1, review_commit: commit };
    await expect(workspaceReviewPaths(workspaceDir, "folder-1", absent)).rejects.toThrow("execution_workspace_review_unavailable");
    expect(await verifyWorkspaceReviewBasis(workspaceDir, "folder-1", absent, join(workspaceDir, ".git"))).toBe("execution_workspace_review_unavailable");
  });

  it("shares the writer's worktree lease key and refuses a launch that is not read-only", async () => {
    const { ref, commit } = await savedWorkspace();
    const review = { ...ref, review_commit: commit };
    expect(workspaceReviewLeaseKey("folder-1", review)).toBe(taskLeaseKey("folder-1", workspaceWorktreeKey(ref)));
    // A writer of the same workspace takes that key exclusively.
    expect(launchLeasePlan({ isolation: undefined, workspace_access: [] }, false, "folder-1", taskLeaseKey("folder-1", workspaceWorktreeKey(ref))).exclusive)
      .toContain(workspaceReviewLeaseKey("folder-1", review));
    const frames: Record<string, unknown>[] = [];
    await handleLaunch({ run_id: "reviewer", launch_id: randomUUID(), argv: [process.execPath, "-e", "require('fs').writeFileSync('bad.txt','bad')"],
      workspace: { kind: "location", workspace_location_id: "folder-1", execution_workspace: review } } as never, frame => { frames.push(frame as Record<string, unknown>); }, () => {});
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(frames.find(f => f.type === "complete")).toMatchObject({ exit_code: 1, error: "execution_workspace_review_requires_read_only" });
    expect(existsSync(join(workspaceDir, "bad.txt"))).toBe(false);
  });
  it("starts an observing Run beside the worktree's writer, read-only, and never without read-only", async (ctx) => {
    const {ref,root}=await savedWorkspace();
    const launch=(isolation:Record<string,unknown>)=>{
      const frames:Record<string,unknown>[]=[];
      const script="const fs=require('fs');let w='refused';try{fs.writeFileSync('observer.txt','x');w='wrote'}catch{}console.log(fs.readFileSync('result.txt','utf8').trim()+' '+w)";
      const done=new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('the observing Run waited for the writer')),20000);
        void handleLaunch({run_id:'observer-'+randomUUID(),launch_id:randomUUID(),argv:[process.execPath,'-e',script],isolation,
          workspace:{kind:'location',workspace_location_id:'folder-1',execution_workspace:ref}} as never,
          frame=>{frames.push(frame as Record<string,unknown>);if(frame.type==='complete'){clearTimeout(timer);resolve();}},()=>{});
      });
      return done.then(()=>frames);
    };
    expect((await launch({sandbox_mode:'read_write',egress_profile:'default',observe:true})).find(f=>f.type==='complete'))
      .toMatchObject({exit_code:1,error:'workspace_observe_requires_read_only'});
    if(!(await probeReadOnlyWorkspace()).supported)return ctx.skip();
    // The delegated Agent at work holds its worktree exclusively for as long as it runs.
    const key=workspaceReviewLeaseKey('folder-1',ref),holder={runId:'writer',launchId:randomUUID()};
    expect(await acquireLocationLeases([key,'folder-1'],holder,()=>{},[])).toBe('acquired');
    try{
      const frames=await launch({sandbox_mode:'read_only',egress_profile:'default',observe:true});
      expect(frames.some(f=>f.type==='waiting_for_workspace')).toBe(false);
      expect(JSON.stringify(frames)).toContain('work refused');
      expect(existsSync(join(root,'observer.txt'))).toBe(false);
    }finally{releaseLocationLeases([key,'folder-1'],holder.launchId);}
  });
  it("refuses a frozen review without namespace support instead of launching writable", async () => {
    const {ref,commit,root}=await savedWorkspace();
    process.env.RAINVER_HOST_BWRAP='/bin/false';
    const frames:Record<string,unknown>[]=[];
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('no completion')),5000);
      void handleLaunch({run_id:'namespace-review',launch_id:randomUUID(),argv:[process.execPath,'-e',"require('fs').writeFileSync('bad.txt','bad')"],
        isolation:{sandbox_mode:'read_only'},workspace:{kind:'location',workspace_location_id:'folder-1',execution_workspace:{...ref,review_commit:commit}}} as never,
        frame=>{frames.push(frame as Record<string,unknown>);if(frame.type==='complete'){clearTimeout(timer);resolve();}},()=>{});
    });
    expect(frames.find(f=>f.type==='complete')).toMatchObject({exit_code:1,error:'execution_workspace_review_namespace_unavailable'});
    expect(frames.some(f=>f.type==='launched')).toBe(false);
    expect(existsSync(join(root,'bad.txt'))).toBe(false);
  });

  it.each([
    {bubblewrap:'exits 1',does:'exit 1',started:false},
    {bubblewrap:'reports something else, and goes on',does:"echo 'not ready' >&3; exec sleep 20",started:false},
    // As the namespace's shell does, but in two writes.
    {bubblewrap:'reports in parts that it is built',does:'while [ "$1" != -- ]; do shift; done; shift 5; printf rea >&3; sleep 0.2; printf \'dy\\n\' >&3; exec "$@"',started:true},
  ])("says that a Run is launched only once its namespace is built: $bubblewrap",async({does,started})=>{
    const {ref,commit}=await savedWorkspace(),standIn=join(configDir,'bwrap');
    await writeFile(standIn,`#!/bin/sh\n${does}\n`,{mode:0o755});
    process.env.RAINVER_HOST_BWRAP=standIn;
    const probe=vi.spyOn(readOnlyWorkspace,'probeReadOnlyWorkspace').mockResolvedValue({supported:true,mechanism:'bwrap-v1',reason:null});
    // It is read in a namespace of its own, not in the one in question.
    const basis=vi.spyOn(readOnlyWorkspace,'captureReadOnlyBasis').mockResolvedValue(null);
    // Takes the Run's delivery, so that its completion is about the namespace.
    const server=createServer((_,response)=>{response.setHeader('content-type','application/json');response.end('{}');});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    await saveConfig({...await requireConfig(),server_url:`http://127.0.0.1:${(server.address() as AddressInfo).port}`});
    const frames:Record<string,unknown>[]=[];
    try{
      void handleLaunch({run_id:randomUUID(),launch_id:randomUUID(),argv:['/bin/sh','-c','echo ran'],
        isolation:{sandbox_mode:'read_only'},workspace:{kind:'location',workspace_location_id:'folder-1',execution_workspace:{...ref,review_commit:commit}}} as never,
        frame=>{frames.push(frame as Record<string,unknown>);},()=>{});
      await vi.waitFor(()=>expect(frames.some(f=>f.type==='complete')).toBe(true),{timeout:15_000});
    }finally{probe.mockRestore();basis.mockRestore();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    expect(frames.filter(f=>f.type==='launched')).toHaveLength(started?1:0);
    expect(frames.filter(f=>f.type==='output').map(f=>f.chunk).join('')).toBe(started?'ran\n':'');
    expect(frames.find(f=>f.type==='complete')).toMatchObject(started?{exit_code:0,error:null}:{exit_code:1,error:'execution_workspace_review_namespace_unavailable'});
  });
});
