import type { FileTarget, FileUseKind, FileUseRef } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";

/** A person asking to read. `includeOversight: false` reads as the person alone, without an owner's or admin's oversight. */
export interface FileReader {
  spaceId: string;
  userId: string;
  includeOversight: boolean;
}

export interface FileActor {
  spaceId: string;
  userId: string;
}

/** A row a site's gate consults: a registered content resource type and its id. */
export interface LockRef {
  object_type: "space_object" | "artifact" | "source_connection" | "source_item" | "source_snapshot";
  object_id: string;
}

/** Exists only for a full read. `visibility` and `access_level` are the endpoint's stored policy, not this person's level. */
export interface SiteReadGrant {
  visibility: string;
  access_level: string;
  /** Opens exactly this version, also when a newer one exists. */
  open_path: string;
}

/** A version that was just written, as the object that shows it needs it. */
export interface NewVersion {
  file_id: string;
  version_id: string;
  ordinal: number;
  file_name: string;
  /** What the person called it; without one the site names it after the file. */
  title: string | null;
  media_type: string;
  byte_size: number;
  /** Null only for content that nothing has hashed yet. */
  sha256: string | null;
}

/** One object that shows a version, to describe. */
export interface ShownVersion {
  endpointId: string;
  versionId: string;
  ordinal: number;
}

/** What the reader finds at one object that shows a version. */
export interface DescribedVersion extends SiteReadGrant {
  endpointId: string;
  versionId: string;
  title: string;
}

/**
 * The module that shows files of one kind answers for access to them (ADR
 * 0041). It asks its own existing gates; files keep no permission.
 */
export interface FileUseSite {
  kind: FileUseKind;
  /**
   * A grant only when the person may read this exact version in full now. Asked only from the use's first version on.
   * `proof` is what the site's own module made when its gate let this reader in, earlier in the same request, so that one
   * request asks the gate once. The site alone tells a proof from anything else, and without one it asks its gate.
   */
  authorizeRead(db: Queryable, reader: FileReader, endpointId: string, version: { versionId: string; ordinal: number }, proof?: unknown): Promise<SiteReadGrant | null>;
  /** The rows `authorizeRead` and `manageable` consult, for the write lock. */
  readLockRefs(db: Queryable, endpointId: string, versionId: string): Promise<LockRef[]>;
  /** The grant of each version at its object, with the object's title, only where `authorizeRead` would give it. */
  describe(db: Queryable, reader: FileReader, shown: readonly ShownVersion[]): Promise<DescribedVersion[]>;
  /** The current readers of a Project who cannot read this version in full here, each as that person alone. */
  uncoveredReaders(db: Queryable, spaceId: string, endpointId: string, versionId: string, projectId: string): Promise<string[]>;
  /**
   * Those of these versions that are shared with the Project for good: at the object everybody who reads the Project reads
   * them in full now, and who joins later will too, because nothing but the Project decides. A row on the way that is not
   * shared with the Space, or only in summary, that belongs to another Project or that a connection delivered still
   * decides for each person. Answered as `<endpointId>:<versionId>`.
   */
  sharedForGood(db: Queryable, spaceId: string, shown: readonly Pick<ShownVersion, "endpointId" | "versionId">[], projectId: string): Promise<string[]>;
  /**
   * Everybody in the Space who will read a further version of the file in full at one of these objects, each as that
   * person alone. That may be more people than read the newest version there: the site gives a new version the access of
   * the object as it is now. Asked in one statement for all of the objects, because a write holds its locks meanwhile.
   */
  newVersionReaders(db: Queryable, spaceId: string, endpointIds: readonly string[]): Promise<string[]>;
  /**
   * Hears how a download it began ended, in the transaction that ends it and
   * holds the ingest: it may only enqueue work. A commit does not call it.
   */
  ingestSettled?(tx: Queryable, ingest: SettledIngest): Promise<void>;
  /** Absent for a site that only shows files: nothing can be placed there through an upload. */
  writes?: FileUseWrites;
}

export interface SettledIngest {
  ingestId: string;
  spaceId: string;
  /** Who pays. */
  userId: string | null;
  use: FileUseRef;
  /** `received` still waits for the site's commit. */
  state: "received" | "failed" | "cancelled" | "expired";
  intent: Record<string, unknown>;
}

export interface FileUseWrites {
  /**
   * Those of the objects that the person may manage: their own, and in a Project
   * they read, for a Project owner, also what they can read in full themselves.
   * Asked about removed objects too, before they come back. It takes no lock.
   */
  manageable(db: Queryable, actor: FileActor, endpointIds: readonly string[]): Promise<string[]>;
  /** Whether the object is this person's own. Managing it as a Project owner does not make it theirs. */
  isOwn(db: Queryable, actor: FileActor, endpointId: string): Promise<boolean>;
  /** Whether the server may fetch further originals for the object. Absent when it never does. */
  isFetched?(db: Queryable, spaceId: string, endpointId: string): Promise<boolean>;
  /** Creates the object that shows the version at `target`. */
  attach(tx: Queryable, actor: FileActor, target: FileTarget, version: NewVersion): Promise<{ endpointId: string }>;
  /** Moves an object that already shows the file on to its new version. */
  versionAdded(tx: Queryable, actor: FileActor, endpointId: string, version: NewVersion): Promise<void>;
  /** The use was just removed: the object no longer shows the file. */
  detach(tx: Queryable, actor: FileActor, endpointId: string): Promise<void>;
  /** The use was just brought back. Throws 409 `file_restore_conflict` when something newer stands in the object's place. */
  restore(tx: Queryable, actor: FileActor, endpointId: string): Promise<void>;
}

/** Static boot composition: the owning module registers its site from its init path. */
class FileUseSiteRegistry {
  private readonly sites = new Map<FileUseKind, { owner: string; site: FileUseSite }>();

  register(owner: string, site: FileUseSite): void {
    const existing = this.sites.get(site.kind);
    if (existing && existing.owner !== owner) {
      throw new Error(`File use ${site.kind} is already registered by ${existing.owner}`);
    }
    this.sites.set(site.kind, { owner, site });
  }

  find(kind: FileUseKind): FileUseSite | null {
    return this.sites.get(kind)?.site ?? null;
  }

  get(kind: FileUseKind): FileUseSite {
    const site = this.find(kind);
    if (!site) throw new Error(`No module shows files as ${kind}`);
    return site;
  }

  writes(kind: FileUseKind): FileUseWrites {
    const { writes } = this.get(kind);
    if (!writes) throw new Error(`Files of kind ${kind} are only shown`);
    return writes;
  }

  /** Test-only. */
  __resetForTests(): void {
    this.sites.clear();
  }

  /** Test-only: takes every site away until the returned function puts them back, whatever was registered meanwhile. */
  __detachForTests(): () => void {
    const before = [...this.sites];
    this.sites.clear();
    return () => {
      this.sites.clear();
      for (const [kind, entry] of before) this.sites.set(kind, entry);
    };
  }
}

export const fileUseSites = new FileUseSiteRegistry();

export function endpointLockRef(use: FileUseRef): LockRef | null {
  if (use.kind === "note_attachment") return null; // The site supplies its owning Note.
  return { object_type: use.kind === "source_item" ? "source_item" : "artifact", object_id: use.id };
}

/** Which use a target makes. */
export function targetUseKind(target: FileTarget): FileUseKind {
  return target.kind === "reading" ? "source_item" : "project_document";
}

interface AuthorizedVersion {
  versionId: string;
  blobId: string;
  fileName: string;
  mediaType: string | null;
  byteSize: number | null;
}

/** Not exported: only `authorizeFileUse` makes one, so holding it proves that a site just said yes. */
class AuthorizedUse {
  readonly #version: AuthorizedVersion;

  constructor(version: AuthorizedVersion) {
    this.#version = version;
  }

  static versionOf(authorized: AuthorizedUse): AuthorizedVersion {
    return authorized.#version;
  }
}

export type AuthorizedFileUse = AuthorizedUse;

/** Throws for anything that `authorizeFileUse` did not make. */
export const authorizedVersion = (authorized: AuthorizedFileUse): AuthorizedVersion => AuthorizedUse.versionOf(authorized);

/**
 * Asks the site of `use` whether this person may read a version of it in full
 * now: the newest, or `versionId` when it belongs to the use's file and is not
 * older than the use. Null for everything else; the caller answers 404.
 * `proof` goes to the site (`FileUseSite.authorizeRead`).
 */
export async function authorizeFileUse(
  db: Queryable,
  reader: FileReader,
  use: FileUseRef,
  versionId?: string,
  proof?: unknown,
): Promise<{
  authorized: AuthorizedFileUse; grant: SiteReadGrant; fileId: string; versionId: string; ordinal: number;
  fileName: string;
  /** Null for content from before files that nothing has verified yet. */
  mediaType: string | null;
} | null> {
  const site = fileUseSites.find(use.kind);
  if (!site) return null;
  const row = (await db.query<{
    file_id: string; version_id: string; ordinal: number; file_name: string;
    blob_id: string; media_type: string | null; byte_size: string | null;
  }>(
    `SELECT v.file_id, v.id AS version_id, v.ordinal, v.file_name, b.id AS blob_id, b.media_type, b.byte_size
       FROM file_uses u
       JOIN files f ON f.id = u.file_id AND f.trashed_at IS NULL
       JOIN file_versions v ON v.file_id = f.id AND v.ordinal >= u.first_ordinal AND v.purged_at IS NULL
       JOIN file_blobs b ON b.id = v.blob_id
      WHERE u.space_id = $1 AND u.use_kind = $2 AND u.removed_at IS NULL
        AND COALESCE(u.source_item_id, u.artifact_id, CASE WHEN u.use_kind = 'note_attachment' THEN u.id END) = $3
        AND ($4::varchar IS NULL OR v.id = $4)
      ORDER BY v.ordinal DESC LIMIT 1`,
    [reader.spaceId, use.kind, use.id, versionId ?? null],
  )).rows[0];
  if (!row) return null;
  const grant = await site.authorizeRead(db, reader, use.id, { versionId: row.version_id, ordinal: row.ordinal }, proof);
  if (!grant) return null;
  return {
    authorized: new AuthorizedUse({
      versionId: row.version_id, blobId: row.blob_id, fileName: row.file_name, mediaType: row.media_type,
      byteSize: row.byte_size === null ? null : Number(row.byte_size),
    }),
    grant, fileId: row.file_id, versionId: row.version_id, ordinal: row.ordinal, fileName: row.file_name, mediaType: row.media_type,
  };
}
