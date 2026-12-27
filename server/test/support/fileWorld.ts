import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { FileReceipt, FileResolution, FileTarget, FileUseRef } from "@rainver/protocol";
import type { ServerConfig } from "../../src/config.js";
import type { ServerModule } from "../../src/gateway/routeRegistry.js";
import { loadConfig } from "../../src/config.js";
import { __setAuthIdentityForTests } from "../../src/modules/auth/identity.js";
import { filesModule } from "../../src/modules/files/index.js";
import { serveFile } from "../../src/modules/files/serving.js";
import { authorizeFileUse, fileUseSites, type DescribedVersion, type FileUseSite, type NewVersion } from "../../src/modules/files/useSites.js";
import { fileObjectStore } from "../../src/modules/files/store/index.js";
import { INGEST_VERIFY_JOB, verifyIngest } from "../../src/modules/files/verification.js";
import { projectReaderFromSql, projectReaderPredicateSql } from "../../src/modules/projects/access.js";
import { dbPool, HttpError, resolveIdentity, sendRouteError, type Queryable } from "../../src/modules/routeUtils/common.js";
import { systemActionsModule } from "../../src/modules/systemActions/index.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./domainSeeds.js";
import { claimJobForHandler } from "./jobClaim.js";
import { buildModuleServer } from "./moduleServer.js";
import { resetTables } from "./resetTables.js";
import type { TestDatabase } from "./testDatabase.js";

export const TUS = { "tus-resumable": "1.0.0", "content-type": "application/offset+octet-stream" };
/** On every answer of a route that serves file bytes. */
export const SAFE_HEADERS = {
  "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'", "cross-origin-resource-policy": "same-origin",
};
export const pdf = (body = "") => Buffer.from(`%PDF-1.4\n%\xff\xd8\n${body}\n%%EOF\n`, "latin1");
export const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A place that shows files, over real rows: the owner manages it, `space_shared` lets the Space read it. */
function testSite(kind: FileUseRef["kind"]): FileUseSite {
  const table = kind === "source_item" ? "source_items" : "artifacts";
  return {
    kind,
    async authorizeRead(db, reader, id, version) {
      const row = (await db.query<{ visibility: string; access_level: string }>(
        `SELECT visibility, access_level FROM ${table}
          WHERE id = $1 AND space_id = $2 AND (owner_user_id = $3 OR (visibility = 'space_shared' AND access_level = 'full'))`,
        [id, reader.spaceId, reader.userId],
      )).rows[0];
      return row ? { ...row, open_path: `/test/${kind}/${id}?version=${version.versionId}` } : null;
    },
    async readLockRefs(_db, id) {
      return [{ object_type: kind === "source_item" ? "source_item" : "artifact", object_id: id }];
    },
    async describe(db, reader, shown) {
      const labels: DescribedVersion[] = [];
      for (const { endpointId, ...version } of shown) {
        const grant = await this.authorizeRead(db, reader, endpointId, version);
        if (grant) labels.push({ endpointId, versionId: version.versionId, ...grant, title: (await db.query<{ title: string }>(`SELECT title FROM ${table} WHERE id = $1`, [endpointId])).rows[0]!.title });
      }
      return labels;
    },
    async uncoveredReaders(db, spaceId, id, _versionId, projectId) {
      return (await db.query<{ user_id: string }>(
        `SELECT reader.id AS user_id ${projectReaderFromSql("$1", "reader", "member")} JOIN ${table} shown ON shown.id = $3
          WHERE ${projectReaderPredicateSql("$1", "$2", "reader")}
            AND NOT (shown.owner_user_id = reader.id OR (shown.visibility = 'space_shared' AND shown.access_level = 'full'))`,
        [spaceId, projectId, id])).rows.map((row) => row.user_id);
    },
    async sharedForGood(db, spaceId, shown, projectId) {
      const keys: string[] = [];
      for (const { endpointId, versionId } of shown) {
        const { rows: [row] } = await db.query<{ open: boolean }>(`SELECT visibility = 'space_shared' AND access_level = 'full' AS open FROM ${table} WHERE id = $1`, [endpointId]);
        if (row?.open && !(await this.uncoveredReaders(db, spaceId, endpointId, versionId, projectId)).length) keys.push(`${endpointId}:${versionId}`);
      }
      return keys;
    },
    newVersionReaders: async (db, spaceId, ids) => (await db.query<{ user_id: string }>(
      `SELECT DISTINCT member.user_id FROM space_memberships member JOIN ${table} shown ON shown.id = ANY($2::varchar[])
        WHERE member.space_id = $1 AND member.status = 'active'
          AND (shown.owner_user_id = member.user_id OR (shown.visibility = 'space_shared' AND shown.access_level = 'full'))`,
      [spaceId, ids])).rows.map((row) => row.user_id),
    writes: {
      detach: async () => undefined,
      restore: async () => undefined,
      isOwn: async (tx, actor, id) => (await tx.query(`SELECT 1 FROM ${table} WHERE id = $1 AND owner_user_id = $2`, [id, actor.userId])).rows.length > 0,
      manageable: async (tx, actor, ids) => (await tx.query<{ id: string }>(
        `SELECT id FROM ${table} WHERE id = ANY($1::varchar[]) AND owner_user_id = $2`, [ids, actor.userId])).rows.map((row) => row.id),
      async attach(tx, actor, target, version) {
        const endpointId = randomUUID();
        const visibility = target.kind === "reading" && target.project_id ? target.visibility : "private";
        if (kind === "source_item") {
          await tx.query(
            `INSERT INTO source_items (id, space_id, owner_user_id, visibility, item_type, title, first_seen_at, last_seen_at,
                                       content_state, retention_policy, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'file', $5, now(), now(), 'snapshot_saved', 'full_snapshot', now(), now())`,
            [endpointId, actor.spaceId, actor.userId, visibility, version.title ?? version.file_name],
          );
        } else {
          await tx.query(
            `INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility,
                                    file_version_id, created_at, updated_at)
             VALUES ($1, $2, 'project_document', $3, '[]', $4, $5, 'private', $6, now(), now())`,
            [endpointId, actor.spaceId, version.title ?? version.file_name, actor.userId, target.project_id, version.version_id],
          );
        }
        return { endpointId };
      },
      async versionAdded(tx, _actor, id, version: NewVersion) {
        if (kind === "project_document") await tx.query("UPDATE artifacts SET file_version_id = $2 WHERE id = $1", [id, version.version_id]);
        else await tx.query("UPDATE source_items SET updated_at = now() WHERE id = $1", [id]);
      },
    },
  };
}

/**
 * For `beforeAll`, which runs the returned function as the file's teardown. Files share one module graph per worker, so an
 * earlier one may have registered the real sites: they are set aside, not replaced, and are back for the next file.
 */
export function useTestSites(): () => void {
  const restore = fileUseSites.__detachForTests();
  fileUseSites.register("test", testSite("source_item"));
  fileUseSites.register("test", testSite("project_document"));
  return restore;
}

export interface FileWorld {
  config: ServerConfig;
  app: FastifyInstance;
  db: Queryable;
  space: string;
  project: string;
  /** Owns the Space and the Project. */
  owner: string;
  /** Another member of the Space who is not in the Project. */
  member: string;
  as(userId: string, spaceId?: string): void;
  act(operation: string, input: unknown, key?: string): Promise<{ status: number; data: any; error: any }>;
  /** A query operation, as the current person. */
  ask(operation: string, input: unknown): Promise<{ status: number; data: any; error: any }>;
  begin(bytes: number, options?: { name?: string; target?: FileTarget }): Promise<string>;
  patch(uploadId: string, offset: number, bytes: Buffer, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  verify(uploadId: string): Promise<{ state: string }>;
  /** Begins, sends and verifies; the upload then waits for its place. */
  receive(bytes: Buffer, options?: { name?: string; target?: FileTarget }): Promise<string>;
  commit(uploadId: string, target?: FileTarget, resolution?: FileResolution, key?: string): Promise<{ status: number; data: FileReceipt; error: any }>;
  add(bytes: Buffer, options?: { name?: string; target?: FileTarget; resolution?: FileResolution }): Promise<FileReceipt>;
  /** Reads through a test route that authorizes the use for the current person, as an owning module's route does. */
  open(use: FileUseRef, options?: { version?: string; headers?: Record<string, string>; method?: "GET" | "HEAD"; inline?: boolean }): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

export const READING: FileTarget = { kind: "reading", project_id: null };

export async function createFileWorld(database: TestDatabase, options: { quotaBytes?: number; modules?: ServerModule[] } = {}): Promise<FileWorld> {
  const db = database.pool;
  // A new storage root beside rows that name objects would be storage that is not mounted.
  await resetTables(db, ["file_ingests", "file_uses", "file_versions", "files", "file_blob_locations", "file_blobs", "settings"], { cascade: true });
  const space = randomUUID(), project = randomUUID(), owner = randomUUID(), member = randomUUID();
  await seedSpaceOwnerProject(db, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db, { space, user: member });
  const home = await mkdtemp(join(tmpdir(), "rainver-files-"));
  const config = loadConfig({
    SERVER_DATABASE_URL: database.connectionUri, RAINVER_HOME: home,
    ...(options.quotaBytes === undefined ? {} : { FILE_STORAGE_DEFAULT_QUOTA_BYTES: String(options.quotaBytes) }),
  });
  const app = buildModuleServer(config, [systemActionsModule, filesModule, {
    name: "fileReadTest",
    registerRoutes: (server) => server.route({
      method: ["GET", "HEAD"], url: "/api/v1/test-files/:kind/:id",
      handler: async (request, reply) => {
        try {
          const identity = await resolveIdentity(config, request, reply);
          if (!identity) return reply;
          const { kind, id } = request.params as FileUseRef;
          const found = await authorizeFileUse(dbPool(config), { ...identity, includeOversight: true }, { kind, id },
            (request.query as { version?: string }).version);
          if (!found) throw new HttpError(404, "Not found");
          return await serveFile(reply, request, config, found.authorized);
        } catch (error) {
          return sendRouteError(reply, error);
        }
      },
    }),
  }, ...options.modules ?? []]);
  const as = (userId: string, spaceId = space) => __setAuthIdentityForTests({ spaceId, userId });
  as(owner);

  const world: FileWorld = {
    config, app, db, space, project, owner, member, as,
    async act(operation, input, key = randomUUID()) {
      const response = await app.inject({ method: "POST", url: `/api/v1/actions/${operation}`, payload: JSON.stringify(input),
        headers: { "content-type": "application/json", "idempotency-key": key } });
      const body = response.json();
      return { status: response.statusCode, data: body.data, error: body.error };
    },
    async ask(operation, input) {
      const response = await app.inject({ method: "GET", url: `/api/v1/queries/${operation}`, query: { input: JSON.stringify(input) } });
      const body = response.json();
      return { status: response.statusCode, data: body.data, error: body.error };
    },
    async begin(bytes, { name = "paper.pdf", target = READING } = {}) {
      const begun = await world.act("file.upload.begin", { file_name: name, byte_size: bytes, target });
      if (begun.status !== 200) throw new Error(JSON.stringify(begun));
      return begun.data.upload_id;
    },
    patch: (uploadId, offset, bytes, headers = {}) => app.inject({
      method: "PATCH", url: `/api/v1/files/uploads/${uploadId}`, payload: bytes, headers: { ...TUS, "upload-offset": String(offset), ...headers },
    }),
    async verify(uploadId) {
      const job = (await db.query<{ id: string }>(
        "SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2 AND status = 'pending'", [INGEST_VERIFY_JOB, uploadId])).rows[0];
      if (!job) throw new Error("No verification is waiting");
      return verifyIngest(config, await claimJobForHandler(db, job.id));
    },
    async receive(bytes, beginOptions) {
      const uploadId = await world.begin(bytes.length, beginOptions);
      const sent = await world.patch(uploadId, 0, bytes);
      if (sent.statusCode !== 204) throw new Error(sent.body);
      await world.verify(uploadId);
      return uploadId;
    },
    commit: (uploadId, target = READING, resolution = { kind: "new_file" }, key) =>
      world.act("file.upload.commit", { upload_id: uploadId, target, resolution }, key),
    async add(bytes, { name, target = READING, resolution } = {}) {
      const committed = await world.commit(await world.receive(bytes, { name, target }), target, resolution);
      if (committed.status !== 200) throw new Error(JSON.stringify(committed));
      return committed.data;
    },
    open: (use, { version, headers, method = "GET", inline } = {}) => app.inject({
      method, url: `/api/v1/test-files/${use.kind}/${use.id}`, headers,
      query: { ...(version ? { version } : {}), ...(inline ? { disposition: "inline" } : {}) },
    }),
    async close() {
      __setAuthIdentityForTests(null);
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
  return world;
}

/** Makes the owner the instance admin, who hears of what only they can put right. */
export async function makeOwnerAdmin(world: FileWorld): Promise<void> {
  const personal = randomUUID();
  const { email } = (await world.db.query<{ email: string }>("SELECT email FROM users WHERE id = $1", [world.owner])).rows[0]!;
  await world.db.query("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Me', 'personal', now(), now())", [personal]);
  await world.db.query("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), personal, world.owner]);
  Object.assign(world.config, { instanceAdminEmail: email });
}

/** A cover picture of a file, with its object. */
export async function addCover(world: FileWorld, file: FileReceipt, state = "ready"): Promise<string> {
  const id = randomUUID(), key = `${world.space}/${randomUUID()}`, bytes = Buffer.from("cover");
  await fileObjectStore(world.config).append({ bucket: "files", key }, 0, (async function* () { yield bytes; })(), bytes.length);
  await world.db.query(
    `INSERT INTO file_derivatives (id, space_id, version_id, kind, spec, backend, bucket, object_key, media_type, state, created_at)
     VALUES ($1, $2, $3, 'pdf_cover', 1, 'server_local', 'files', $4, 'image/webp', $5, now())`, [id, world.space, file.version_id, key, state]);
  return id;
}
