import { runGit } from '@rainver/folder-read';
import {folderIoHarness} from './support/folderIoHarness.js';
import * as folderIoDomain from '../src/modules/projectFolders/ioDomain.js';
import {FolderIoRefusal} from '../src/modules/projectFolders/ioIntentRepository.js';
import { join } from "node:path";
import { seedServerHost, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { projectFoldersModule } from "../src/modules/projectFolders/routeModule.js";
import { __setProjectFolderIdentityForTests } from "../src/modules/projectFolders/routes.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { loadConfig } from "../src/config.js";
import { PgProjectFolderRepository } from "../src/modules/projectFolders/repository.js";
import { PgProjectFileRevisionStore } from "../src/modules/projectFolders/fileRevisionStore.js";
import { PgRunSandboxManager } from "../src/modules/projectFolders/sandbox.js";
import { PgHostRepository } from "../src/modules/hosts/repository.js";
import type { RunRecord } from "../src/modules/runs/repository.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import type { FolderReadResult } from "../src/modules/hosts/connectionRegistry.js";

const SPACE = "11111111-1111-4111-8111-111111111111";
const OTHER_SPACE = "22222222-2222-4222-8222-222222222222";
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const SECOND_PROJECT = "44444444-4444-4444-8444-444444444444";
const OTHER_PROJECT = "55555555-5555-4555-8555-555555555555";
const HOST = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";


const db = useTestDatabase(import.meta.filename, { max: 4 });

afterEach(() => __setProjectFolderIdentityForTests(null));

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["workspace_locations", "project_folders", "projects", "space_memberships", "users", "spaces", "hosts", "machines"],
    { cascade: true },
  );
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Owner', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [USER],
  );
  await seedServerHost(db.pool, { id: HOST });
  for (const spaceId of [SPACE, OTHER_SPACE]) {
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
       VALUES ($1, 'Space', 'household', $2, now(), now())`,
      [spaceId, USER],
    );
  }
  await db.pool.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
     VALUES
       ($1,$4,$5,'One','active',now(),now()),
       ($2,$4,$5,'Two','active',now(),now()),
       ($3,$6,$5,'Other','active',now(),now())`,
    [PROJECT, SECOND_PROJECT, OTHER_PROJECT, SPACE, USER, OTHER_SPACE],
  );
  await seedMainlineRoomsForAllProjects(db.pool);
  await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES(gen_random_uuid()::varchar,$1,$3,'member','active',now(),now()),(gen_random_uuid()::varchar,$2,$3,'member','active',now(),now())",[SPACE,OTHER_SPACE,USER]);
});

async function insertFolder(
  db: Pool,
  input: { id: string; spaceId?: string; projectId?: string; rootPath: string; primary?: boolean },
) {
  await db.query(
    `INSERT INTO project_folders (
       id, space_id, project_id, created_by_user_id, name, status,
       kind, is_primary, protected, system_managed, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$1,'active','code',$5,false,false,now(),now())`,
    [
      input.id,
      input.spaceId ?? SPACE,
      input.projectId ?? PROJECT,
      USER,
      input.primary ?? false,
    ],
  );
  // Every folder this helper creates gets exactly one active Location.
  return db.query(
    `INSERT INTO workspace_locations (
       id, space_id, project_folder_id, execution_host_id, execution_host_kind,
       root_path, execution_ready, status, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,'server',$5,true,'active',now(),now())`,
    [randomUUID(), input.spaceId ?? SPACE, input.id, HOST, input.rootPath],
  );
}

/**
 * Save to Folder is the only human write path onto a Host. These tests use a
 * real database. The route tests next door do not.
 */
async function draftFolder(pool: Pool, id: string): Promise<{ folderRoot: string; repo: PgProjectFolderRepository; io:Awaited<ReturnType<typeof folderIoHarness>>; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "rainver-folder-drafts-"));
  const workspaceRoot = join(root, "workspaces");
  const folderRoot = join(workspaceRoot, id);
  await mkdir(folderRoot, { recursive: true });
  await insertFolder(pool, { id, rootPath: folderRoot });
  return {
    folderRoot,
    io:await folderIoHarness(pool,loadConfig({WORKSPACE_ROOT:workspaceRoot,SERVER_DATABASE_URL:db.connectionUri}),{spaceId:SPACE,userId:USER}),
    repo: new PgProjectFolderRepository(
      pool,
      loadConfig({ WORKSPACE_ROOT: workspaceRoot, SERVER_DATABASE_URL: db.connectionUri }),
    ),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function draftBody(input: {
  content: string;
  relativePath: string;
  baseSha256?: string | null;
  preserveBom?: boolean;
  expectedVersion?: number | null;
  lineEndingMode?: "lf" | "crlf" | "mixed" | "none";
}): Record<string, unknown> {
  const baseSha256 = input.baseSha256 ?? null;
  return {
    target_kind: baseSha256 ? "existing" : "new",
    ...(input.expectedVersion !== undefined ? { expected_version: input.expectedVersion } : {}),
    relative_path: input.relativePath,
    base_exists: Boolean(baseSha256),
    base_sha256: baseSha256,
    content: input.content,
    content_sha256: createHash("sha256").update(input.content, "utf8").digest("hex"),
    byte_size: Buffer.byteLength(input.content, "utf8"),
    source_encoding: "utf8",
    preserve_bom: input.preserveBom ?? false,
    line_ending_mode: input.lineEndingMode ?? "lf",
  };
}

describe("Project Folder database invariants", () => {
  it("serves a registered Folder's own files but no symbolic link below it, whether the file or a parent directory", async (ctx) => {
    // Plan §17.2 scenario 10 across the server: a registered Folder, the
    // Project read gate and the shared folder reader together.
    if (!db.available || !db.pool) return ctx.skip();
    const { folderRoot, repo, cleanup } = await draftFolder(db.pool, "16161616-1616-4616-8616-161616161616");
    const outside = await mkdtemp(join(tmpdir(), "rainver-folder-outside-"));
    try {
      await writeFile(join(folderRoot, "notes.md"), "inside\n");
      await writeFile(join(outside, "secret.txt"), "outside\n");
      await mkdir(join(folderRoot, "docs"));
      await writeFile(join(folderRoot, "docs", "real.md"), "real\n");
      await symlink(join(outside, "secret.txt"), join(folderRoot, "link.txt"));
      await symlink(outside, join(folderRoot, "escape"));
      await symlink(join(folderRoot, "docs"), join(folderRoot, "alias"));
      const identity = { spaceId: SPACE, userId: USER };
      const folderId = "16161616-1616-4616-8616-161616161616";

      await expect(repo.getFile(identity, PROJECT, folderId, "notes.md")).resolves.toMatchObject({ content: "inside\n" });
      await expect(repo.getFile(identity, PROJECT, folderId, "link.txt")).rejects.toMatchObject({ statusCode: 403 });
      await expect(repo.getFile(identity, PROJECT, folderId, "escape/secret.txt")).rejects.toMatchObject({ statusCode: 403 });
      // Even a link that stays inside the root is refused: a later swap of
      // its target could not be told apart from the original.
      await expect(repo.getFile(identity, PROJECT, folderId, "alias/real.md")).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      await rm(outside, { recursive: true, force: true });
      await cleanup();
    }
  });

  it("does not inspect or delete drafts through a Folder id from another Project", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "15151515-1515-4515-8515-151515151515";
    const root = await mkdtemp(join(tmpdir(), "rainver-cross-project-folder-"));
    try {
      await insertFolder(db.pool, { id: folderId, projectId: SECOND_PROJECT, rootPath: root });
      const repo = new PgProjectFolderRepository(
        db.pool,
        loadConfig({ WORKSPACE_ROOT: root, SERVER_DATABASE_URL: db.connectionUri }),
      );
      const identity = { spaceId: SPACE, userId: USER };
      const draft = await repo.upsertDraft(
        identity,
        SECOND_PROJECT,
        folderId,
        draftBody({ content: "private\n", relativePath: "private.txt" }),
      );

      await expect(repo.unregister(identity, PROJECT, folderId, { confirm: true })).resolves.toBe(false);
      await expect(db.pool.query(`SELECT id FROM project_file_drafts WHERE id=$1`, [draft.id]))
        .resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to unregister a Folder that history still references, with a reason", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = randomUUID();
    const root = await mkdtemp(join(tmpdir(), "rainver-used-folder-"));
    try {
      await insertFolder(db.pool, { id: folderId, rootPath: root });
      await db.pool.query(
        `INSERT INTO activity_records (
           id, space_id, user_id, project_folder_id, activity_type, title, content, payload_json,
           occurred_at, created_at, status, updated_at, source_kind, source_trust, visibility, owner_user_id
         ) VALUES ($1,$2,$3,$4,'note','Used','Used the Folder','{}'::jsonb,now(),now(),'processed',now(),
                   'project_folder_event','internal_system','private',$3)`,
        [randomUUID(), SPACE, USER, folderId],
      );
      const repo = new PgProjectFolderRepository(
        db.pool,
        loadConfig({ WORKSPACE_ROOT: root, SERVER_DATABASE_URL: db.connectionUri }),
      );

      await expect(repo.unregister({ spaceId: SPACE, userId: USER }, PROJECT, folderId, { confirm: true }))
        .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "project_folder_in_use" } });
      await expect(db.pool.query(`SELECT id FROM project_folders WHERE id=$1`, [folderId]))
        .resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats expected_version null as an absent-draft precondition", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "14141414-1414-4414-8414-141414141414";
    const { repo, cleanup } = await draftFolder(db.pool, folderId);
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const first = draftBody({ content: "first\n", relativePath: "race.txt", expectedVersion: null });
      await repo.upsertDraft(identity, PROJECT, folderId, first);
      await expect(repo.upsertDraft(identity, PROJECT, folderId, {
        ...first,
        content: "stale tab\n",
        content_sha256: createHash("sha256").update("stale tab\n").digest("hex"),
        byte_size: Buffer.byteLength("stale tab\n"),
      })).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "draft_version_conflict" } });
    } finally {
      await cleanup();
    }
  });

  it("lists and gets Project-inherited Folders without a Folder-local visibility ACL", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "60606060-6060-4060-8060-606060606060";
    await insertFolder(db.pool, {
      id: folderId,
      rootPath: "/managed/readable",
    });
    const repo = new PgProjectFolderRepository(
      db.pool,
      loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }),
    );
    const identity = { spaceId: SPACE, userId: USER };

    await expect(repo.list(identity, PROJECT, { status: null, limit: 20, offset: 0 }))
      .resolves.toMatchObject({ total: 1, items: [expect.objectContaining({ id: folderId })] });
    await expect(repo.get(identity, PROJECT, folderId))
      .resolves.toMatchObject({ id: folderId, project_id: PROJECT });
  });

  it("rejects a cross-space Project ownership reference", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();

    await expect(
      insertFolder(db.pool, {
        id: "66666666-6666-4666-8666-666666666666",
        spaceId: SPACE,
        projectId: OTHER_PROJECT,
        rootPath: "/managed/cross-space",
      }),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("prevents one physical root from being registered to two Projects", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const rootPath = "/managed/shared";
    await insertFolder(db.pool, {
      id: "77777777-7777-4777-8777-777777777777",
      rootPath,
    });

    await expect(
      insertFolder(db.pool, {
        id: "88888888-8888-4888-8888-888888888888",
        projectId: SECOND_PROJECT,
        rootPath,
      }),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("atomically activates one stale Location for new work", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "12121212-1212-4212-8212-121212121212";
    await insertFolder(db.pool, {
      id: folderId,
      rootPath: "/managed/original-checkout",
    });
    const activeId = (await db.pool.query<{ id: string }>(
      `SELECT id FROM workspace_locations WHERE project_folder_id = $1 AND status = 'active'`,
      [folderId],
    )).rows[0]!.id;
    const candidateId = "13131313-1313-4313-8313-131313131313";
    await db.pool.query(
      `INSERT INTO workspace_locations (
         id, space_id, project_folder_id, execution_host_id, execution_host_kind,
         root_path, execution_ready, status, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'server','/managed/replacement-checkout',true,'stale',now(),now())`,
      [candidateId, SPACE, folderId, HOST],
    );
    const repo = new PgProjectFolderRepository(
      db.pool,
      loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }),
    );

    await expect(repo.activateLocation(
      { spaceId: SPACE, userId: USER },
      PROJECT,
      folderId,
      candidateId,
    )).resolves.toMatchObject({ id: candidateId, status: "active" });
    await expect(db.pool.query<{ id: string; status: string; execution_ready: boolean }>(
      `SELECT id, status, execution_ready FROM workspace_locations
        WHERE project_folder_id = $1 ORDER BY id`,
      [folderId],
    )).resolves.toMatchObject({
      rows: expect.arrayContaining([
        { id: activeId, status: "stale", execution_ready: true },
        { id: candidateId, status: "active", execution_ready: true },
      ]),
    });
  });

  it("rechecks writer authority after a concurrent Project ownership change", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "14141414-1414-4414-8414-141414141414";
    await insertFolder(db.pool, { id: folderId, rootPath: "/managed/race-original" });
    const candidateId = "15151515-1515-4515-8515-151515151515";
    await db.pool.query(
      `INSERT INTO workspace_locations (
         id, space_id, project_folder_id, execution_host_id, execution_host_kind,
         root_path, execution_ready, status, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'server','/managed/race-replacement',true,'stale',now(),now())`,
      [candidateId, SPACE, folderId, HOST],
    );
    const authorityChange = await db.pool.connect();
    await authorityChange.query("BEGIN");
    await authorityChange.query(`UPDATE projects SET owner_user_id = NULL WHERE id = $1`, [PROJECT]);
    const repo = new PgProjectFolderRepository(
      db.pool,
      loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }),
    );
    const activation = repo.activateLocation({ spaceId: SPACE, userId: USER }, PROJECT, folderId, candidateId);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await authorityChange.query("COMMIT");
    authorityChange.release();

    await expect(activation).rejects.toMatchObject({ statusCode: 403 });
    await expect(db.pool.query<{ status: string }>(
      `SELECT status FROM workspace_locations WHERE id = $1`,
      [candidateId],
    )).resolves.toMatchObject({ rows: [{ status: "stale" }] });
  });

  it("allows at most one primary Folder under concurrent inserts", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const attempts = await Promise.allSettled([
      insertFolder(db.pool, {
        id: "99999999-9999-4999-8999-999999999999",
        rootPath: "/managed/primary-a",
        primary: true,
      }),
      insertFolder(db.pool, {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        rootPath: "/managed/primary-b",
        primary: true,
      }),
    ]);

    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
    const count = await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM project_folders
        WHERE project_id = $1 AND is_primary`,
      [PROJECT],
    );
    expect(count.rows[0]?.count).toBe("1");
  });

  it("prepares a zero-copy read-only Folder without requiring Git or writing context into it", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const root = await mkdtemp(join(tmpdir(), "rainver-read-only-folder-"));
    try {
      const workspaceRoot = join(root, "workspaces");
      const folderRoot = join(workspaceRoot, "plain-project");
      const sandboxRoot = join(root, "sandboxes");
      await mkdir(folderRoot, { recursive: true });
      await writeFile(join(folderRoot, "source.txt"), "authoritative source");
      const folderId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      await insertFolder(db.pool, { id: folderId, rootPath: folderRoot });
      const manager = new PgRunSandboxManager(loadConfig({
        RAINVER_HOME: root,
        WORKSPACE_ROOT: workspaceRoot,
        SANDBOX_ROOT: sandboxRoot,
      }), db.pool);
      const prepared = await manager.prepareRunWorkspace({
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        space_id: SPACE,
        project_folder_id: folderId,
        required_sandbox_level: "read_only",
      } as RunRecord);

      expect(prepared).toMatchObject({
        sandbox_cwd: folderRoot,
        sandbox_kind: "read_only_project",
        cleanup_kind: "plain_workdir",
        project_folder_root: folderRoot,
        base_commit_sha: null,
      });
      expect(prepared.context_cwd).toContain(join(sandboxRoot, "read-only-context"));
      await expect(readFile(join(folderRoot, "source.txt"), "utf8"))
        .resolves.toBe("authoritative source");
      await expect(readFile(join(folderRoot, "AGENTS.md"), "utf8")).rejects.toThrow();

      await manager.cleanupRunWorkspace({
        runId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        spaceId: SPACE,
        cleanupKind: prepared.cleanup_kind,
        sandboxCwd: prepared.context_cwd,
        workspaceRoot: prepared.project_folder_root,
      });
      await expect(readFile(join(folderRoot, "source.txt"), "utf8"))
        .resolves.toBe("authoritative source");
      await expect(readFile(prepared.context_cwd!, "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stamps a new Folder to the server host (ADR 0016)", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const root = await mkdtemp(join(tmpdir(), "rainver-managed-folder-git-"));
    try {
      const repo = new PgProjectFolderRepository(
        db.pool,
        loadConfig({ WORKSPACE_ROOT: join(root, "workspaces"), SERVER_DATABASE_URL: db.connectionUri }),
      );
      const identity = { spaceId: SPACE, userId: USER };
      const io=await folderIoHarness(db.pool,loadConfig({WORKSPACE_ROOT:join(root,'workspaces'),SERVER_DATABASE_URL:db.connectionUri}),identity);
      const created = await io.run('project.folder.create',{project_id:PROJECT,name:'New Managed Folder'});
      const row = await db.pool.query<{
        execution_host_id: string;
        execution_host_kind: string;
        root_path: string;
      }>(
        `SELECT execution_host_id, execution_host_kind, root_path
           FROM workspace_locations WHERE project_folder_id = $1`,
        [created.folder_id],
      );
      expect(row.rows[0]).toMatchObject({ execution_host_id: HOST, execution_host_kind: "server" });
      expect(await repo.getGitStatus(identity, PROJECT, String(created.folder_id))).toMatchObject({
        is_repo: true,
        files: [],
        truncated: false,
      });

      const folderRoot = row.rows[0]!.root_path;
      expect((await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], folderRoot)).code).toBe(0);
      expect((await runGit(['ls-tree', '-r', 'HEAD'], folderRoot)).stdout).toBe('');
      await writeFile(join(row.rows[0]!.root_path, "created.txt"), "created\n", "utf8");
      await expect(repo.getGitStatus(identity, PROJECT, String(created.folder_id))).resolves.toMatchObject({
        is_repo: true,
        files: [{ path: "created.txt", status: "untracked" }],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports an offline remote host while keeping server-only sandbox prep blocked (ADR 0016 B62-B64)", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const hosts = new PgHostRepository(db.pool);
    const issued = await hosts.issuePairingCode(USER, "Remote Test Box");
    if ("statusCode" in issued) throw new Error("expected success");
    const remoteFolderId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await db.pool.query(
      `INSERT INTO project_folders (
         id, space_id, project_id, created_by_user_id, name, status,
         kind, is_primary, protected, system_managed, registered_from, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'Remote Folder','active','code',false,false,false,'daemon_registered',now(),now())`,
      [remoteFolderId, SPACE, PROJECT, USER],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations (
         id, space_id, project_folder_id, execution_host_id, execution_host_kind,
         root_path, execution_ready, status, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'remote',NULL,false,'active',now(),now())`,
      [randomUUID(), SPACE, remoteFolderId, issued.host_id],
    );
    const repo = new PgProjectFolderRepository(
      db.pool,
      loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }),
    );
    const identity = { spaceId: SPACE, userId: USER };

    await expect(repo.getTree(identity, PROJECT, remoteFolderId)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "host_offline" } });
    await expect(repo.getFile(identity, PROJECT, remoteFolderId, "x")).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "host_offline" } });
    await expect(repo.getGitStatus(identity, PROJECT, remoteFolderId)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "host_offline" } });
    await expect(repo.getGitDiff(identity, PROJECT, remoteFolderId, null)).rejects.toMatchObject({ statusCode: 409, responseBody: { code: "host_offline" } });

    const manager = new PgRunSandboxManager(
      loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }),
      db.pool,
    );
    await expect(
      manager.prepareRunWorkspace({
        id: "fefefefe-fefe-4fef-8fef-fefefefefefe",
        space_id: SPACE,
        project_folder_id: remoteFolderId,
        required_sandbox_level: "read_only",
      } as RunRecord),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("previews a file revision from someone else's paired Host only for that Host's owner", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const hostOwner = randomUUID();
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, 'Host owner', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [hostOwner],
    );
    const issued = await new PgHostRepository(db.pool).issuePairingCode(hostOwner, "Their Laptop");
    if ("statusCode" in issued) throw new Error("expected success");
    const folderId = randomUUID();
    const locationId = randomUUID();
    await db.pool.query(
      `INSERT INTO project_folders (id, space_id, project_id, created_by_user_id, name, status, kind, is_primary, protected, system_managed, registered_from, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'Their Folder','active','code',false,false,false,'daemon_registered',now(),now())`,
      [folderId, SPACE, PROJECT, USER],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations (id, space_id, project_folder_id, execution_host_id, execution_host_kind, root_path, execution_ready, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'remote',NULL,false,'active',now(),now())`,
      [locationId, SPACE, folderId, issued.host_id],
    );
    const revision = await new PgProjectFileRevisionStore(db.pool).createInTransaction(db.pool, {
      spaceId: SPACE, projectId: PROJECT, projectFolderId: folderId, workspaceLocationId: locationId,
      path: "src/config.ts", beforeExists: true, beforeContent: "THEIR FORMER FILE", afterExists: true,
      afterSha256: null, userId: hostOwner,
    });
    const repo = new PgProjectFolderRepository(
      db.pool,
      loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }),
    );

    await expect(repo.previewRevision({ spaceId: SPACE, userId: USER }, PROJECT, folderId, revision.id))
      .rejects.toMatchObject({ statusCode: 403, responseBody: { code: "host_not_owned" } });
  });

  it("rejects a remote-host Folder that carries a root_path at the database level", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = randomUUID();
    await db.pool.query(
      `INSERT INTO project_folders (
         id, space_id, project_id, created_by_user_id, name, status,
         kind, is_primary, protected, system_managed, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'Bad Remote Folder','active','code',false,false,false,now(),now())`,
      [folderId, SPACE, PROJECT, USER],
    );
    await expect(
      db.pool.query(
        `INSERT INTO workspace_locations (
           id, space_id, project_folder_id, execution_host_id, execution_host_kind,
           root_path, execution_ready, status, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,'remote','/should/not/exist',false,'active',now(),now())`,
        [randomUUID(), SPACE, folderId, HOST],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("round-trips all live remote read kinds with owner/audit gates", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const hosts = new PgHostRepository(db.pool);
    const issued = await hosts.issuePairingCode(USER, "Remote Read Box");
    if ("statusCode" in issued) throw new Error("expected success");
    await db.pool.query(`UPDATE hosts SET status = 'online', last_heartbeat_at = now() WHERE id = $1`, [issued.host_id]);
    const folderId = "abababab-abab-4aba-8bab-abababababab";
    const locationId = "cdcdcdcd-cdcd-4cdc-8dcd-cdcdcdcdcdcd";
    await db.pool.query(
      `INSERT INTO project_folders (id, space_id, project_id, created_by_user_id, name, status, kind, is_primary, protected, system_managed, registered_from, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'Remote Read Folder','active','code',false,false,false,'daemon_registered',now(),now())`,
      [folderId, SPACE, PROJECT, USER],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations (id, space_id, project_folder_id, execution_host_id, execution_host_kind, root_path, execution_ready, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'remote',NULL,false,'active',now(),now())`,
      [locationId, SPACE, folderId, issued.host_id],
    );
    const remoteResults: Record<string, unknown> = {
      tree: { name: "repo", path: ".", type: "dir", children: [] },
      file: { path: "README.md", content: "hello\n", size: 6, line_count: 2 },
      git_status: { is_repo: true, branch: "main", files: [], truncated: false },
      git_diff: { diff: "", path: null, truncated: false, redacted: false },
    };
    const request = vi.spyOn(sharedHostConnectionRegistry, "requestFolderRead").mockImplementation(async (_hostId, frame) => ({
      ok: true,
      kind: frame.kind as "tree" | "file" | "git_status" | "git_diff",
      result: remoteResults[String(frame.kind)]!,
    }) as FolderReadResult);
    try {
      const repo = new PgProjectFolderRepository(db.pool, loadConfig({ WORKSPACE_ROOT: "/tmp/rainver-project-folders-test", SERVER_DATABASE_URL: db.connectionUri }));
      const identity = { spaceId: SPACE, userId: USER };
      await expect(repo.getTree(identity, PROJECT, folderId)).resolves.toMatchObject({ name: "repo" });
      await expect(repo.getFile(identity, PROJECT, folderId, "README.md")).resolves.toMatchObject({ content: "hello\n" });
      await expect(repo.getGitStatus(identity, PROJECT, folderId)).resolves.toMatchObject({ branch: "main" });
      await expect(repo.getGitDiff(identity, PROJECT, folderId, null)).resolves.toMatchObject({ diff: "" });
      expect(request).toHaveBeenCalledTimes(4);
      await expect(repo.getFile(identity, PROJECT, folderId, "/Users/alice/private.txt"))
        .rejects.toMatchObject({ statusCode: 403, responseBody: { code: "path_forbidden" } });
      await expect(repo.getGitDiff(identity, PROJECT, folderId, "/Users/alice/private.txt"))
        .rejects.toMatchObject({ statusCode: 403, responseBody: { code: "path_forbidden" } });
      expect(request).toHaveBeenCalledTimes(4);

      await db.pool.query(
        `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source) VALUES ($1, 'Viewer', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
        ["dededede-dede-4ded-8ded-dededededede"],
      );
      await db.pool.query(
        `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES (gen_random_uuid()::varchar,$1,$2,'member','active',now(),now())`,
        [SPACE, "dededede-dede-4ded-8ded-dededededede"],
      );
      await db.pool.query(
        `INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES (gen_random_uuid()::varchar,$1,$2,$3,'viewer','active',now(),now())`,
        [SPACE, PROJECT, "dededede-dede-4ded-8ded-dededededede"],
      );
      await expect(repo.getTree({ spaceId: SPACE, userId: "dededede-dede-4ded-8ded-dededededede" }, PROJECT, folderId))
        .rejects.toMatchObject({ statusCode: 403, responseBody: { code: "host_not_owned" } });
      // Searching a Folder is reading its directories: the same machine-owner rule, asked of the same Host read.
      await expect(repo.searchFiles({ spaceId: SPACE, userId: "dededede-dede-4ded-8ded-dededededede" }, PROJECT, folderId, "plan"))
        .rejects.toMatchObject({ statusCode: 403, responseBody: { code: "host_not_owned" } });
      expect(request).toHaveBeenCalledTimes(4);
      request.mockResolvedValueOnce({ ok: true, kind: "tree", result: { name: "repo", path: ".", type: "dir", children: [
        { name: "docs", path: "docs", type: "dir" }, { name: "plan.md", path: "plan.md", type: "file", size: 3 }] } } as FolderReadResult)
        .mockResolvedValueOnce({ ok: true, kind: "tree", result: { name: "docs", path: "docs", type: "dir", children: [
          { name: "launch-plan.md", path: "docs/launch-plan.md", type: "file", size: 4 }] } } as FolderReadResult);
      await expect(repo.searchFiles(identity, PROJECT, folderId, "PLAN")).resolves.toEqual({ incomplete: false, items: [
        { path: "plan.md", name: "plan.md", size: 3 }, { path: "docs/launch-plan.md", name: "launch-plan.md", size: 4 }] });
      // The reader leaves while the machine is still answering: that one read is cancelled and no other is sent.
      const gone = new AbortController();
      const sent = request.mock.calls.length;
      request.mockImplementationOnce((_hostId, _frame, signal) => new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("folder read cancelled")), { once: true });
        gone.abort(new Error("reader left"));
      }));
      await expect(repo.searchFiles(identity, PROJECT, folderId, "PLAN", gone.signal)).rejects.toThrow();
      expect(request.mock.calls.length).toBe(sent + 1);
      expect(request.mock.calls.at(-1)![2]!.aborted).toBe(true);
      request.mockResolvedValueOnce({ ok: false, error: "path_forbidden", message: "blocked" });
      await expect(repo.getFile(identity, PROJECT, folderId, "README.md"))
        .rejects.toMatchObject({ statusCode: 403, responseBody: { code: "path_forbidden" } });
      request.mockResolvedValueOnce({ ok: false, error: "host_timeout" });
      await expect(repo.getTree(identity, PROJECT, folderId))
        .rejects.toMatchObject({ statusCode: 409, responseBody: { code: "host_timeout" } });
      const audits = await db.pool.query<{ metadata_json: Record<string, unknown> }>(
        `SELECT metadata_json FROM policy_decision_records WHERE resource_id = $1 AND action = 'project_folder.read' ORDER BY created_at DESC LIMIT 5`,
        [folderId],
      );
      expect(audits.rows.length).toBeGreaterThanOrEqual(5);
      expect(audits.rows.every((row) => row.metadata_json?.host_id === issued.host_id)).toBe(true);
    } finally {
      request.mockRestore();
    }
  });
  it("does not restore a deleted file over the unsaved new file the person is writing elsewhere", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "17171717-1717-4717-8717-171717171717";
    const { repo, io, cleanup } = await draftFolder(db.pool, folderId);
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const location = (await db.pool.query<{ id: string }>(
        `SELECT id FROM workspace_locations WHERE project_folder_id = $1`, [folderId],
      )).rows[0]!.id;
      // The unsaved new file: the person's one new-file draft in this Location.
      const todo = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({ content: "- buy milk\n", relativePath: "notes/todo.md" }));
      // A revision of another file that has since been deleted from disk.
      const revision = await new PgProjectFileRevisionStore(db.pool).create({
        spaceId: SPACE, projectId: PROJECT, projectFolderId: folderId, workspaceLocationId: location,
        path: "a.txt", beforeExists: true, beforeContent: "old a\n", afterExists: true, afterSha256: null, userId: USER,
      });

      await expect(io.run('project.folder.revision.restore',{project_id:PROJECT,folder_id:folderId,revision_id:revision.id}))
        .rejects.toMatchObject({ statusCode: 409, code: "draft_version_conflict" });
      await expect(db.pool.query<{ relative_path: string; content: string }>(
        `SELECT relative_path, content FROM project_file_drafts WHERE id = $1`, [todo.id],
      )).resolves.toMatchObject({ rows: [{ relative_path: "notes/todo.md", content: "- buy milk\n" }] });

      // Larger than a draft may be: refused, not stored past the limit.
      const oversized = await new PgProjectFileRevisionStore(db.pool).create({
        spaceId: SPACE, projectId: PROJECT, projectFolderId: folderId, workspaceLocationId: location,
        path: "big.txt", beforeExists: true, beforeContent: "x".repeat(1_048_577), afterExists: true, afterSha256: null, userId: USER,
      });
      await expect(io.run('project.folder.revision.restore',{project_id:PROJECT,folder_id:folderId,revision_id:oversized.id}))
        .rejects.toMatchObject({ statusCode: 422 });
    } finally {
      await cleanup();
    }
  });

  /** A file that does not exist yet is how every new file starts. The local
   *  host reports that as `FolderReadError("not_found")`. Do not turn that
   *  into a 404. This draft creates the file. */
  it("creates a file that is not on the local host yet", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const { folderRoot, repo, io, cleanup } = await draftFolder(db.pool, "16161616-1616-4616-8616-161616161616");
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const folderId = "16161616-1616-4616-8616-161616161616";
      await db.pool.query("UPDATE spaces SET snapshot_retention_days_default = 13 WHERE id = $1", [SPACE]);
      const content = "# Today\n";
      const draft = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({ content, relativePath: "today.md" }));

      const saved = await io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,
        draft_id: draft.id,
        draft_version: draft.version,
      });

      expect(saved).toMatchObject({
        draft_deleted: true,
        kind:'save_draft',path:'today.md',
        revision: { path: "today.md", before_exists: false, after_exists: true },
      });
      const { rows } = await db.pool.query(
        "SELECT extract(epoch FROM expires_at - created_at)::int AS seconds FROM project_file_revisions WHERE project_folder_id = $1",
        [folderId],
      );
      expect(rows).toEqual([{ seconds: 13 * 86400 }]);
      await expect(readFile(join(folderRoot, "today.md"), "utf8")).resolves.toBe(content);
      await expect(db.pool.query(
        `SELECT 1 FROM project_file_drafts WHERE id = $1`,
        [draft.id],
      )).resolves.toMatchObject({ rowCount: 0 });
    } finally {
      await cleanup();
    }
  });

  it("recovers a recorded file effect after its final database transaction fails", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "13131313-1313-4313-8313-131313131313";
    const { folderRoot, repo, io, cleanup } = await draftFolder(db.pool, folderId);
    const revisionFailure = vi.spyOn(PgProjectFileRevisionStore.prototype, "createInTransaction")
      .mockRejectedValueOnce(new Error("forced revision failure"));
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const draft = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({
        content: "temporary\n",
        relativePath: "rollback.txt",
      }));

      await expect(io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,
        draft_id: draft.id,
        draft_version: draft.version,
      })).rejects.toMatchObject({code:'folder_io_incomplete'});
      await expect(readFile(join(folderRoot,'rollback.txt'),'utf8')).resolves.toBe('temporary\n');
      revisionFailure.mockRestore();
      await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE job_type='project_folder_io'");
      expect((await io.process()).status).toBe('completed');
      expect((await db.pool.query('SELECT id FROM project_file_revisions WHERE project_folder_id=$1',[folderId])).rows).toHaveLength(1);
    } finally {
      revisionFailure.mockRestore();
      await cleanup();
    }
  });

  /** The save result is what the editor keeps as the file's current state.
   *  It has to be byte-honest. Do not report the body without `has_bom`.
   *  The next save would strip the BOM off a Windows-authored file. */
  it.each(['resume','independent_edit','revoked','cancelled'] as const)('settles an unacknowledged write safely: %s',async(mode)=>{
    if(!db.available)return;
    const folderId=randomUUID(),{folderRoot,repo,io,cleanup}=await draftFolder(db.pool,folderId);
    const secret='PRIVATE frozen draft body\n',path='unknown.txt',input={project_id:PROJECT,folder_id:folderId};
    const write=vi.spyOn(folderIoDomain,'writeFrozenDraft').mockImplementationOnce(async()=>{
      // The physical effect happened; only its acknowledgement was lost.
      await writeFile(join(folderRoot,path),secret);
      throw new FolderIoRefusal('folder_write_unconfirmed');
    });
    try{
      const draft=await repo.upsertDraft({spaceId:SPACE,userId:USER},PROJECT,folderId,draftBody({content:secret,relativePath:path}));
      const command={...input,draft_id:draft.id,draft_version:draft.version},accepted=await io.submit('project.folder.draft.save',command);
      expect(accepted.http_status).toBe(202);
      const receipt=('data'in accepted.body?accepted.body.data:null) as{id:string;job_id:string};
      await io.process();write.mockRestore();
      expect(await io.read(receipt.id)).toMatchObject({status:'prepared',effect_json:{write_started:true}});
      if(mode==='independent_edit')await writeFile(join(folderRoot,path),'Independent editor\n');
      if(mode==='revoked')await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1",[PROJECT]);
      if(mode==='cancelled')await io.queue.cancelJob(receipt.job_id,null);
      else{
        await db.pool.query("UPDATE jobs SET scheduled_at=now()-interval '1 second' WHERE id=$1",[receipt.job_id]);
        await io.process();
      }
      if(mode==='resume'){
        const finished=await io.read(receipt.id);
        expect(finished.status).toBe('succeeded');expect(JSON.stringify(finished.frozen_json)).not.toContain(secret);expect(JSON.stringify(finished.effect_json)).not.toContain(secret);
        expect(finished.effect_json).toMatchObject({applied:true,after_sha256:createHash('sha256').update(secret).digest('hex')});
        expect((await db.pool.query('SELECT id FROM project_file_revisions WHERE project_folder_id=$1',[folderId])).rows).toHaveLength(1);
      }else{
        if(mode==='revoked')await db.pool.query("UPDATE projects SET status='active' WHERE id=$1",[PROJECT]);
        const refused=await io.submit('project.folder.draft.save',command);
        expect(refused.http_status).toBe(409);
        expect(JSON.stringify(refused.body)).not.toContain(secret);
        const pending=await io.read(receipt.id);
        // Cancelled Job reconciliation is lazy at admission. Regardless of the
        // materialized status, the old durable scope always fences fresh keys.
        if(mode!=='cancelled')expect(pending.status).toBe('needs_attention');
        expect(JSON.stringify(pending.frozen_json)).toContain('PRIVATE frozen draft body');
        expect(pending.effect_json).toMatchObject({write_started:true,desired:{content:secret}});
        if(mode==='cancelled'){
          const closed=await io.submit('project.folder.draft.close_save',{...input,intent_id:receipt.id});
          expect(closed.http_status,JSON.stringify(closed.body)).toBe(200);
          expect(await io.read(receipt.id)).toMatchObject({status:'failed',error_code:'folder_save_closed'});
        }
      }
      await expect(readFile(join(folderRoot,path),'utf8')).resolves.toBe(mode==='independent_edit'?'Independent editor\n':secret);
    }finally{write.mockRestore();await cleanup();}
  });

  it.each(['already_written','original_preimage','independent_edit'] as const)('recovers the exact fenced Save after %s',async state=>{
    if(!db.available)return;
    const folderId=randomUUID(),{folderRoot,repo,io,cleanup}=await draftFolder(db.pool,folderId);
    const path='recovery.txt',file=join(folderRoot,path),before='Original bytes\n',desired='PRIVATE exact recovery text\n';
    const write=vi.spyOn(folderIoDomain,'writeFrozenDraft').mockImplementationOnce(async()=>{
      await writeFile(file,desired);
      throw new FolderIoRefusal('folder_write_unconfirmed');
    });
    try{
      await writeFile(file,before);
      const draft=await repo.upsertDraft({spaceId:SPACE,userId:USER},PROJECT,folderId,draftBody({content:desired,relativePath:path,baseSha256:createHash('sha256').update(before).digest('hex')}));
      const action='project.folder.draft.save',input={project_id:PROJECT,folder_id:folderId,draft_id:draft.id,draft_version:draft.version};
      const first=await io.submit(action,input),receipt=('data'in first.body?first.body.data:null) as{id:string;job_id:string};
      expect(first.http_status).toBe(202);
      expect((await io.process()).status).toBe('deferred');
      write.mockRestore();
      const retry={...input,retry_intent_id:receipt.id};
      expect((await io.submit(action,retry)).http_status).toBe(409);
      expect(await io.queue.cancelJob(receipt.job_id,null)).toBe(true);
      if(state==='original_preimage')await writeFile(file,before);
      if(state==='independent_edit')await writeFile(file,'Independent edit\n');
      const key=randomUUID(),accepted=await io.submit(action,retry,key);
      const resumed=('data'in accepted.body?accepted.body.data:null) as{id:string;job_id:string};
      expect(accepted.http_status,JSON.stringify(accepted.body)).toBe(202);
      expect(resumed.id).toBe(receipt.id);
      expect(resumed.job_id).not.toBe(receipt.job_id);
      expect((await io.submit(action,retry,key)).body).toEqual(accepted.body);
      expect((await io.process()).status).toBe('completed');
      if(state==='independent_edit'){
        await expect(readFile(file,'utf8')).resolves.toBe('Independent edit\n');
        expect(await io.read(receipt.id)).toMatchObject({status:'needs_attention'});
        expect((await db.pool.query('SELECT id FROM project_file_drafts WHERE id=$1',[draft.id])).rows).toHaveLength(1);
        expect((await io.submit(action,input)).http_status).toBe(409);
        const conflictHash=createHash('sha256').update('Independent edit\n').digest('hex');
        const newDraft=await repo.upsertDraft({spaceId:SPACE,userId:USER},PROJECT,folderId,
          draftBody({content:desired,relativePath:path,baseSha256:conflictHash,expectedVersion:draft.version}));
        const closed=await io.submit('project.folder.draft.close_save',{project_id:PROJECT,folder_id:folderId,intent_id:receipt.id});
        expect(closed.http_status,JSON.stringify(closed.body)).toBe(200);
        const closedIntent=await io.read(receipt.id);
        expect(closedIntent).toMatchObject({status:'failed',error_code:'folder_save_closed'});
        expect(JSON.stringify(closedIntent)).not.toContain('PRIVATE exact recovery text');
        await expect(readFile(file,'utf8')).resolves.toBe('Independent edit\n');
        expect((await db.pool.query('SELECT version FROM project_file_drafts WHERE id=$1',[newDraft.id])).rows).toEqual([{version:newDraft.version}]);
        const fresh=await io.submit(action,{...input,draft_id:newDraft.id,draft_version:newDraft.version});
        expect(fresh.http_status,JSON.stringify(fresh.body)).toBe(202);
        expect((await io.process()).status).toBe('completed');
        await expect(readFile(file,'utf8')).resolves.toBe(desired);
        expect((await db.pool.query('SELECT id FROM project_file_revisions WHERE project_folder_id=$1',[folderId])).rows).toHaveLength(1);
        return;
      }
      await expect(readFile(file,'utf8')).resolves.toBe(desired);
      expect(await io.read(receipt.id)).toMatchObject({status:'succeeded',result_json:{draft_deleted:true}});
      expect((await db.pool.query('SELECT id FROM project_file_revisions WHERE project_folder_id=$1',[folderId])).rows).toHaveLength(1);
      expect(JSON.stringify(await io.read(receipt.id))).not.toContain('PRIVATE exact recovery text');
    }finally{write.mockRestore();await cleanup();}
  });

  it('releases a cancelled pre-effect intent with body cleanup before accepting a fresh key',async(ctx)=>{
    if(!db.available)return ctx.skip();
    const folderId=randomUUID(),{repo,io,cleanup}=await draftFolder(db.pool,folderId);
    try{
      const draft=await repo.upsertDraft({spaceId:SPACE,userId:USER},PROJECT,folderId,draftBody({content:'PRIVATE cancelled body',relativePath:'cancelled.txt'}));
      const input={project_id:PROJECT,folder_id:folderId,draft_id:draft.id,draft_version:draft.version};
      const accepted=await io.submit('project.folder.draft.save',input),receipt=('data'in accepted.body?accepted.body.data:null) as{id:string;job_id:string};
      expect(await io.queue.cancelJob(receipt.job_id,null)).toBe(true);
      expect((await io.submit('project.folder.draft.save',input)).http_status).toBe(202);
      const old=await io.read(receipt.id);expect(old).toMatchObject({status:'failed',error_code:'folder_job_cancelled'});
      expect(JSON.stringify(old.frozen_json)).not.toContain('PRIVATE cancelled body');
      expect((await io.process()).status).toBe('completed');
    }finally{await cleanup();}
  });

  it('drops private body copies after a safe refusal without writing a file',async(ctx)=>{
    if(!db.available)return ctx.skip();
    const folderId=randomUUID(),{repo,io,cleanup}=await draftFolder(db.pool,folderId);
    try{
      const draft=await repo.upsertDraft({spaceId:SPACE,userId:USER},PROJECT,folderId,draftBody({content:'PRIVATE obsolete body',relativePath:'old.txt'}));
      const accepted=await io.submit('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,draft_id:draft.id,draft_version:draft.version}),receipt=('data'in accepted.body?accepted.body.data:null) as{id:string};
      await repo.upsertDraft({spaceId:SPACE,userId:USER},PROJECT,folderId,draftBody({content:'New body',relativePath:'old.txt',expectedVersion:draft.version}));
      await io.process();const old=await io.read(receipt.id);
      expect(old).toMatchObject({status:'failed',error_code:'draft_version_conflict'});
      expect(JSON.stringify(old.frozen_json)).not.toContain('PRIVATE obsolete body');expect(JSON.stringify(old.effect_json)).not.toContain('PRIVATE obsolete body');
    }finally{await cleanup();}
  });

  it("reports a saved file exactly as a fresh read would, BOM included", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "17171717-1717-4717-8717-171717171717";
    const { folderRoot, repo, io, cleanup } = await draftFolder(db.pool, folderId);
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const filePath = join(folderRoot, "bom.txt");
      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      await writeFile(filePath, Buffer.concat([bom, Buffer.from("alpha\n", "utf8")]));
      const opened = await repo.getFile(identity, PROJECT, folderId, "bom.txt");
      expect(opened).toMatchObject({ encoding: "utf8", has_bom: true, content: "alpha\n" });

      const firstEdit = "alpha\nbeta\n";
      const firstDraft = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({
        content: firstEdit, relativePath: "bom.txt", baseSha256: opened.sha256, preserveBom: true,
      }));
      await io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,
        draft_id: firstDraft.id, draft_version: firstDraft.version,
      });

      const onDisk = await readFile(filePath);
      expect(onDisk.subarray(0, 3)).toEqual(bom);
      const savedFile=await repo.getFile(identity,PROJECT,folderId,'bom.txt');
      expect(savedFile).toMatchObject({
        content: firstEdit,
        encoding: "utf8",
        has_bom: true,
        size: onDisk.byteLength,
        sha256: createHash("sha256").update(onDisk).digest("hex"),
      });

      // Exactly what the editor does next: build the following draft from the
      // save result it cached, not from a re-read.
      const secondEdit = "alpha\nbeta\ngamma\n";
      const secondDraft = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({
        content: secondEdit,
        relativePath: "bom.txt",
        baseSha256: savedFile.sha256,
        preserveBom: Boolean(savedFile.has_bom),
      }));
      await io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,
        draft_id: secondDraft.id, draft_version: secondDraft.version,
      });

      expect((await readFile(filePath)).subarray(0, 3)).toEqual(bom);
      await expect(repo.getFile(identity, PROJECT, folderId, "bom.txt"))
        .resolves.toMatchObject({ has_bom: true, content: secondEdit });
    } finally {
      await cleanup();
    }
  });

  it("saves an explicitly converted UTF-16 draft as UTF-8", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "18181818-1818-4818-8818-181818181818";
    const { folderRoot, repo, io, cleanup } = await draftFolder(db.pool, folderId);
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const filePath = join(folderRoot, "utf16.txt");
      await writeFile(filePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("alpha\r\n", "utf16le")]));
      const opened = await repo.getFile(identity, PROJECT, folderId, "utf16.txt", { includeUtf16Preview: true });
      expect(opened).toMatchObject({ encoding: "utf16le", conversion_available: true, content: "alpha\r\n" });
      const converted = "alpha\nbeta\n";
      const draft = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({
        content: converted,
        relativePath: "utf16.txt",
        baseSha256: opened.sha256,
      }));

      await io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId, draft_id: draft.id, draft_version: draft.version });

      await expect(readFile(filePath, "utf8")).resolves.toBe(converted);
      await expect(repo.getFile(identity, PROJECT, folderId, "utf16.txt"))
        .resolves.toMatchObject({ encoding: "utf8", has_bom: false, content: converted });
    } finally {
      await cleanup();
    }
  });

  it("requires explicit confirmation before normalizing mixed line endings", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const folderId = "19191919-1919-4919-8919-191919191919";
    const { folderRoot, repo, io, cleanup } = await draftFolder(db.pool, folderId);
    try {
      const identity = { spaceId: SPACE, userId: USER };
      const filePath = join(folderRoot, "mixed.txt");
      await writeFile(filePath, "one\r\ntwo\n", "utf8");
      const opened = await repo.getFile(identity, PROJECT, folderId, "mixed.txt");
      const normalized = "one\ntwo\nthree\n";
      const draft = await repo.upsertDraft(identity, PROJECT, folderId, draftBody({
        content: normalized,
        relativePath: "mixed.txt",
        baseSha256: opened.sha256,
        lineEndingMode: "mixed",
      }));

      await expect(io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,
        draft_id: draft.id,
        draft_version: draft.version,
      })).rejects.toMatchObject({
        statusCode: 409,
        code: "mixed_line_endings_confirmation_required",
      });
      await expect(readFile(filePath, "utf8")).resolves.toBe("one\r\ntwo\n");

      await io.run('project.folder.draft.save',{project_id:PROJECT,folder_id:folderId,
        draft_id: draft.id,
        draft_version: draft.version,
        confirm_mixed_line_ending_normalization: true,
      });
      await expect(readFile(filePath, "utf8")).resolves.toBe(normalized);
    } finally {
      await cleanup();
    }
  });
});

it("returns only exact file citations while the current file is readable", async () => {
  const root = await mkdtemp(join(tmpdir(), "rainver-file-citations-"));
  const folder = randomUUID();
  const path = "paper notes.txt";
  const config = loadConfig({ WORKSPACE_ROOT: root, SERVER_DATABASE_URL: db.connectionUri });
  const app = buildModuleServer(config, [projectFoldersModule]);
  try {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, path), "File content");
    await insertFolder(db.pool, { id: folder, rootPath: join(root, folder) });
    const bodyLink = `/spaces/${SPACE}/projects/${PROJECT}/files?${new URLSearchParams({ line: "3", path, view: "preview", folder })}`;
    const note = await new PgKnowledgeRepository(db.pool).createNote({ spaceId: SPACE, userId: USER }, {
      title: "File citation", content_format: "prosemirror_json", visibility: "private",
      content_json: { type: "doc", content: [{ type: "paragraph", content: [
        { type: "text", text: "Citing the file", marks: [{ type: "link", attrs: { href: bodyLink } }] },
      ] }] },
    });
    const read = (project = PROJECT) => app.inject({
      method: "GET", headers: { "sec-fetch-site": "same-origin" }, url: `/api/v1/projects/${project}/folders/${folder}/file/note-backlinks?${new URLSearchParams({ path })}`,
    });
    __setProjectFolderIdentityForTests({ spaceId: SPACE, userId: USER });
    const response = await read();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual([
      { note_id: note.id, title: "File citation", block_id: expect.any(String), excerpt: "Citing the file" },
    ]);
    expect((await read(SECOND_PROJECT)).statusCode).toBe(404);
    await rm(join(root, folder, path));
    const unavailable = await read();
    expect(unavailable.statusCode).toBe(404);
    expect(unavailable.body).not.toContain("File citation");
  } finally {
    __setProjectFolderIdentityForTests(null);
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
