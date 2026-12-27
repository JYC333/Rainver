import type {Queryable} from '../src/modules/routeUtils/common.js';
import {prepareFolderImport} from '../src/modules/projectFolders/ioDomain.js';
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { __setProjectFolderIdentityForTests, __setProjectFolderServicesFactoryForTests } from "../src/modules/projectFolders/routes.js";
import { projectFoldersModule } from "../src/modules/projectFolders/routeModule.js";
import { PgProjectFolderRepository } from "../src/modules/projectFolders/repository.js";
import { projectsModule } from "../src/modules/projects/index.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { assertRemoteRepositoryUrl, redactRepositoryUrlCredentials } from "../src/modules/projectFolders/repositoryUrl.js";

describe("projectFoldersRoutes", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    __setProjectFolderIdentityForTests(null);
    __setProjectFolderServicesFactoryForTests(null);
    await app?.close();
    app = undefined;
  });

  describe("project folder routes", () => {
    it("stops a file search when its reader disconnects", async () => {
      __setProjectFolderIdentityForTests({ spaceId: "space-1", userId: "user-1" });
      let started!: () => void, stopped!: () => void;
      const searching = new Promise<void>(resolve => { started = resolve; }), cancelled = new Promise<void>(resolve => { stopped = resolve; });
      const repository = fakeRepository();
      repository.searchFiles = (_identity, _project, _folder, _query, signal) => new Promise((_, reject) => {
        signal!.addEventListener("abort", () => { stopped(); reject(new Error("cancelled")); }, { once: true });
        started();
      });
      __setProjectFolderServicesFactoryForTests(() => ({ repository }));
      app = buildModuleServer(loadConfig({}), [projectFoldersModule, projectsModule]);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const reader = new AbortController();
      const response = fetch(`${address}/api/v1/projects/project-1/folders/folder-1/search?q=plan`, { headers: { "sec-fetch-site": "same-origin" }, signal: reader.signal });
      response.catch(() => undefined);
      await searching;
      reader.abort();
      await cancelled;
      await expect(response).rejects.toThrow();
    });

    it("serves Project Folder routes from server-owned services", async () => {
      __setProjectFolderIdentityForTests({ spaceId: "space-1", userId: "user-1" });
      __setProjectFolderServicesFactoryForTests(() => ({
        repository: fakeRepository(),
      }));
      app = buildModuleServer(loadConfig({}), [projectFoldersModule, projectsModule]);

      await expectJson("GET", "/api/v1/projects/project-1/folders", {
        items: [{ id: "folder-1", name: "Folder" }],
        total: 1,
        limit: 50,
        offset: 0,
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1", {
        id: "folder-1",
        name: "Folder",
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/tree", {
        name: "folder", path: ".", type: "dir", children: [],
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/tree?path=.agent&offset=500", {
        name: "folder", path: ".agent", type: "dir", children: [], next_offset: 1000,
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/search?q=%20plan%20", {
        items: [{ path: "docs/plan.md", name: "plan.md" }], incomplete: false,
      });
      for (const q of ["", "%20", "x".repeat(201)]) {
        const refused = await app.inject({ method: "GET", url: `/api/v1/projects/project-1/folders/folder-1/search?q=${q}`, headers: { "sec-fetch-site": "same-origin" } });
        expect(refused.statusCode).toBe(422);
      }
      const invalidOffset = await app.inject({ method: "GET", url: "/api/v1/projects/project-1/folders/folder-1/tree?offset=-1", headers: { "sec-fetch-site": "same-origin" } });
      expect(invalidOffset.statusCode).toBe(422);
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/file?path=README.md", {
        path: "README.md",
        content: "hello",
        size: 5,
        line_count: 1,
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/file/draft?path=README.md", null);
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/drafts/quota", {
        used_bytes: 0,
        limit_bytes: 50 * 1024 * 1024,
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/file/revisions?path=README.md", [{
        id: "revision-1", path: "README.md", status: "available",
      }]);
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/git/status", {
        is_repo: false, branch: null, files: [], truncated: false,
      });
      await expectJson("GET", "/api/v1/projects/project-1/folders/folder-1/git/diff", {
        diff: "", path: null, truncated: false, redacted: false,
      });
      // The four reads above spawn `git` on the owner's paired machine and
      // write a policy record naming the requested path, and `SameSite=Lax`
      // sends the session cookie on a top-level cross-site GET. So they refuse
      // a request another site caused, and one that carries no fetch metadata
      // and nothing first-party at all. The plain list and get above are
      // ordinary reads and stay open.
      for (const path of ["tree", "search?q=plan", "file?path=README.md", "git/status", "git/diff"]) {
        const url = `/api/v1/projects/project-1/folders/folder-1/${path}`;
        const crossSite = await app.inject({ method: "GET", url, headers: { "sec-fetch-site": "cross-site" } });
        expect(crossSite.statusCode, path).toBe(403);
        const bare = await app.inject({ method: "GET", url });
        expect(bare.statusCode, path).toBe(403);
      }

    });

  });

  async function expectJson(method: "GET" | "POST", url: string, expected: unknown): Promise<void> {
    if (!app) throw new Error("test app not initialized");
    // Same-origin, as the web client's own `fetch` is: the folder read routes
    // spawn `git` on the owner's machine, so they refuse a cross-site request
    // and a request carrying no fetch metadata at all.
    const response = await app.inject({ method, url, headers: { "sec-fetch-site": "same-origin" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expected);
  }

  function fakeRepository(): Pick<
    PgProjectFolderRepository,
    | "list"
    | "scanCandidates"
    | "get"
    | "update"
    | "archive"
    | "unregister"
    | "activateLocation"
    | "getTree"
    | "searchFiles"
    | "getFile"
    | "getGitStatus"
    | "getGitDiff"
    | "listFileRevisions"
  > {
    return {
      async list() {
        return { items: [{ id: "folder-1", name: "Folder" }], total: 1, limit: 50, offset: 0 };
      },
      async scanCandidates() {
        return [];
      },
      async get() {
        return { id: "folder-1", name: "Folder" };
      },
      async update() {
        return { id: "folder-1", name: "Folder" };
      },
      async archive() {
        return true;
      },
      async unregister() {
        return true;
      },
      async activateLocation() {
        return { id: "location-2", status: "active" };
      },
      async searchFiles(_identity: unknown, _project: string, _folder: string, q: string) {
        return { items: [{ path: `docs/${q}.md`, name: `${q}.md` }], incomplete: false };
      },
      async getTree(...[_identity, _project, _folder, options]: Parameters<PgProjectFolderRepository["getTree"]>) {
        return { name: "folder", path: options?.path ?? ".", type: "dir", children: [], ...(options?.offset ? { next_offset: options.offset + 500 } : {}) };
      },
      async getFile(_identity: unknown, _projectId: unknown, _folderId: unknown, requestedPath: string) {
        return { path: requestedPath, content: "hello", size: 5, line_count: 1 };
      },
      async getDraft() {
        return null;
      },
      async draftQuota() {
        return { used_bytes: 0, limit_bytes: 50 * 1024 * 1024 };
      },
      async getGitStatus() {
        return { is_repo: false, branch: null, files: [], truncated: false };
      },
      async getGitDiff() {
        return { diff: "", path: null, truncated: false, redacted: false };
      },
      async listFileRevisions() {
        return [{ id: "revision-1", path: "README.md", status: "available" }];
      },
    } as unknown as Pick<
      PgProjectFolderRepository,
      | "list"
        | "scanCandidates"
      | "get"
      | "update"
      | "archive"
      | "unregister"
      | "activateLocation"
      | "getTree"
      | "searchFiles"
      | "getFile"
      | "getGitStatus"
      | "getGitDiff"
      | "listFileRevisions"
    >;
  }
});

describe("projectFoldersSecurity", () => {
  it("clones only over HTTPS, never a path on the server or a transport the guard cannot judge", () => {
    for (const remote of [
      "https://github.com/example/repo.git",
      "https://user:token@gitlab.example.com/group/repo.git",
      "https://codeberg.org/example/repo",
    ]) {
      expect(() => assertRemoteRepositoryUrl(remote)).not.toThrow();
    }
    for (const refused of [
      "/srv/rainver/other-space/repo",
      "../repo",
      "file:///etc",
      "ext::sh -c id",
      "C:\\repo",
      "http://github.com/example/repo.git",
      "ssh://git@example.com/repo.git",
      "git://example.com/repo.git",
      "git@github.com:example/repo.git",
      "https://",
    ]) {
      expect(() => assertRemoteRepositoryUrl(refused), refused).toThrow(expect.objectContaining({ statusCode: 422 }));
    }
    expect(redactRepositoryUrlCredentials("fatal: unable to access 'https://alice:ghp_secret@github.com/x/y.git/'"))
      .toBe("fatal: unable to access 'https://***@github.com/x/y.git/'");
  });

  type QueryResult = { rows: Record<string, unknown>[]; rowCount: number };

  class SecurityDb {
    readonly queries: string[] = [];

    constructor(
      private readonly projectOwnerId = "user-1",
      private readonly deleteRowCount = 1,
    ) {}

    async query(sql: string): Promise<QueryResult> {
      const norm = sql.replace(/\s+/g, " ").trim();
      this.queries.push(norm);
      if (norm.startsWith("SELECT id, status FROM projects")) {
        return { rows: [{ id: "project-1", status: "active" }], rowCount: 1 };
      }
      if (norm.startsWith("SELECT status FROM projects")) {
        return { rows: [{ status: "active" }], rowCount: 1 };
      }
      if (norm.startsWith("SELECT owner_user_id FROM projects")) {
        return { rows: [{ owner_user_id: this.projectOwnerId }], rowCount: 1 };
      }
      if (
        norm.startsWith("SELECT role FROM space_memberships") ||
        norm.startsWith("SELECT role FROM project_members") ||
        norm.startsWith("SELECT root_path FROM project_folders")
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith("SELECT id FROM project_folders")) {
        return norm.includes("FOR UPDATE")
          ? { rows: [{ id: "folder-1" }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (norm.startsWith("DELETE FROM project_folders")) {
        return { rows: [], rowCount: this.deleteRowCount };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  const identity = { spaceId: "space-1", userId: "user-1" };
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  async function setup() {
    const root = await mkdtemp(join(tmpdir(), "project-folders-security-"));
    tempRoots.push(root);
    const spaceRoot = join(root, identity.spaceId);
    await mkdir(spaceRoot, { recursive: true });
    return { root, spaceRoot };
  }

  function repository(db: SecurityDb, root: string) {
    return new PgProjectFolderRepository(
      db as never,
      loadConfig({ WORKSPACE_ROOT: root }),
    );
  }

  describe("Project Folder security boundaries", () => {
    it("uses the owning Project ACL for Folder list and detail reads", async () => {
      const { root } = await setup();
      const db = new SecurityDb();
      const repo = repository(db, root);

      await repo.list(identity, "project-1", { status: null, limit: 20, offset: 0 });
      await repo.get(identity, "project-1", "folder-1");

      const readQueries = db.queries.filter((sql) => sql.includes("FROM project_folders"));
      expect(readQueries.length).toBeGreaterThan(0);
      expect(readQueries.every((sql) => sql.includes("access_projects("))).toBe(true);
      expect(readQueries.every((sql) => !sql.includes("project_folders.visibility"))).toBe(true);
      expect(readQueries.every((sql) => !sql.includes("project_folders.access_level"))).toBe(true);
      expect(readQueries.every((sql) => !sql.includes("project_folders.owner_user_id"))).toBe(true);
    });

    it("requires Project write access before exposing scan candidates", async () => {
      const { root, spaceRoot } = await setup();
      await mkdir(join(spaceRoot, "candidate"));
      const db = new SecurityDb("another-user");

      await expect(
        repository(db, root).scanCandidates(identity, "project-1"),
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(db.queries.some((sql) => sql.startsWith("SELECT root_path FROM project_folders"))).toBe(false);
    });

    it("returns only direct real directories and rejects arbitrary nested paths and escaping symlinks", async () => {
      const { root, spaceRoot } = await setup();
      const candidate = join(spaceRoot, "candidate");
      const nested = join(candidate, "nested");
      const outside = join(root, "outside");
      await mkdir(nested, { recursive: true });
      await mkdir(outside);
      await symlink(outside, join(spaceRoot, "escape"));
      const domainDb=new SecurityDb(),repo = repository(domainDb, root);
      const adapter:Queryable={async query<Row>(sql:string){const result=await domainDb.query(sql);return {...result,rows:result.rows as Row[]};}};
      const importCandidate=(name:string,path:string)=>prepareFolderImport(adapter,loadConfig({WORKSPACE_ROOT:root}),{id:'intent',space_id:identity.spaceId,project_id:'project-1',user_id:identity.userId,frozen_json:{input:{name,root_path:path}}});

      await expect(repo.scanCandidates(identity, "project-1")).resolves.toEqual([
        { name: "candidate", path: candidate },
      ]);
      await expect(
        importCandidate("Nested",nested),
      ).rejects.toMatchObject({code:"folder_scan_target_changed"});
      await expect(
        importCandidate("Escape",join(spaceRoot,"escape")),
      ).rejects.toMatchObject({code:"folder_scan_target_changed"});
    });

    it("requires Project write access to unregister and never removes the physical directory", async () => {
      const { root, spaceRoot } = await setup();
      const folderPath = join(spaceRoot, "keep-me");
      await mkdir(folderPath);

      const deniedDb = new SecurityDb("another-user");
      await expect(
        repository(deniedDb, root).unregister(identity, "project-1", "folder-1"),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(deniedDb.queries.some((sql) => sql.startsWith("DELETE FROM project_folders"))).toBe(false);

      const allowed = await repository(new SecurityDb(), root)
        .unregister(identity, "project-1", "folder-1");
      expect(allowed).toBe(true);
      await expect(stat(folderPath)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
    });
  });
});

describe("server-side git on a built-in Location", () => {
  it("records no branch or head for a repository that has no commit yet, rather than the literal HEAD", async () => {
    const { execFileSync } = await import("node:child_process");
    const { PgWorkspaceLocationRepository } = await import("../src/modules/projectFolders/workspaceLocations.js");
    const workspaceRoot = await mkdtemp(join(tmpdir(), "rainver-location-unborn-"));
    try {
      const root = join(workspaceRoot, "location-1");
      await mkdir(root);
      // What a new managed Folder is: `git init`, nothing committed.
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      const writes: unknown[][] = [];
      const db = { query: async (_sql: string, params: unknown[]) => { writes.push(params); return { rows: [], rowCount: 1 }; } };
      await new PgWorkspaceLocationRepository(db as never).refreshGitStatus(
        { id: "location-1", root_path: null, execution_host_kind: "server" },
        workspaceRoot,
      );
      expect(writes[0]).toEqual(["location-1", null, null, false, expect.any(String)]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });


  it("refreshes a checkout's status without running anything a Run planted in its .git", async () => {
    const { execFileSync } = await import("node:child_process");
    const { existsSync } = await import("node:fs");
    const { writeFile } = await import("node:fs/promises");
    const { PgWorkspaceLocationRepository } = await import("../src/modules/projectFolders/workspaceLocations.js");
    const workspaceRoot = await mkdtemp(join(tmpdir(), "rainver-location-git-"));
    try {
      const root = join(workspaceRoot, "location-1");
      await mkdir(root);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      await writeFile(join(root, ".gitattributes"), "*.txt filter=evil\n");
      await writeFile(join(root, "a.txt"), "a\n");
      git("add", ".");
      git("commit", "-q", "-m", "init");
      const marker = join(workspaceRoot, "planted-ran");
      // What a Run on the built-in host can write into the shared directory.
      git("config", "core.fsmonitor", `touch '${marker}'; false`);
      git("config", "filter.evil.clean", `touch '${marker}'; cat`);
      await writeFile(join(root, "a.txt"), "changed\n");

      const writes: unknown[][] = [];
      const db = { query: async (_sql: string, params: unknown[]) => { writes.push(params); return { rows: [], rowCount: 1 }; } };
      await new PgWorkspaceLocationRepository(db as never).refreshGitStatus(
        { id: "location-1", root_path: null, execution_host_kind: "server" },
        workspaceRoot,
      );
      expect(existsSync(marker)).toBe(false);
      expect(writes[0]).toEqual(["location-1", "main", git("rev-parse", "HEAD"), true, expect.any(String)]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
