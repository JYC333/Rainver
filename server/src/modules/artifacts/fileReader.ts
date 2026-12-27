import { basename, extname } from "node:path";
import type { Readable } from "node:stream";
import { PROJECT_DOCUMENT_MIME } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import { recordDetailRead } from "../contentAccess/audit.js";
import { authorizeFileUse } from "../files/index.js";
import { ReaderPdfOriginals } from "../reader/originals.js";
import type { SpaceUserIdentity } from "../routeUtils/common.js";
import type { OpenedPdf } from "../sources/originalFiles.js";
import { openArtifactPath, openStoredPdf } from "../sources/pdfOriginals.js";
import { documentType, registerProjectDocumentFiles } from "./documentFiles.js";
import { artifactToOut, hasFile, PgArtifactRepository, type ArtifactOut, type ArtifactRow } from "./repository.js";

interface ArtifactExport {
  artifact: ArtifactOut;
  filename: string;
  mediaType: string;
  body?: Buffer;
  stream?: Readable;
  original?: ArtifactOriginal;
}

/** A stored original this person was just admitted to. `recordRead` runs before its bytes leave. */
interface ArtifactOriginal {
  opened: OpenedPdf;
  /** Not exportable: only what can be shown in place may leave, and only to be shown. The bytes decide that, not the name or the recorded type. */
  viewOnly: boolean;
  recordRead(): Promise<void>;
}

/** One reading asks for many ranges; a reader opens a file again after this long. */
const CONTENT_READ_LOG_MINUTES = 10;

export class ArtifactNotExportableError extends Error {
  readonly statusCode = 404;
}

/** Opens bytes only after the same full view used by Artifact detail. */
export class PgArtifactFileReader extends PgArtifactRepository {
  static override fromConfig(config: ServerConfig): PgArtifactFileReader {
    if (!config.databaseUrl) throw new Error("Artifact repository requires SERVER_DATABASE_URL");
    return new PgArtifactFileReader(getDbPool(config.databaseUrl), config);
  }

  async exportVisible(
    spaceId: string,
    userId: string,
    artifactId: string,
    projectFolderId?: string | null,
    projectId?: string | null,
    versionId?: string | null,
  ): Promise<ArtifactExport | null> {
    const visible = await this.loadVisibleRow(spaceId, userId, artifactId, { projectId, includeContent: true });
    if (!visible || bodyWithheld(visible.effective_access_level) || (projectId && !visible.exportable)) return null;
    const row = await this.atVersion({ spaceId, userId }, visible, versionId ?? null);
    if (!row) return null;
    if (!row.file_version_id) await recordDetailRead(this.db, {
      spaceId,
      viewerUserId: userId,
      resourceType: "artifact",
      resourceId: artifactId,
    });
    const artifact = artifactToOut(row, true);
    const documentFormat = projectId ? originalFormat(row) : null;
    if (projectId && !documentFormat && row.artifact_type !== "project_document") return null;
    let filename = exportFilename(artifact.title);
    if (documentFormat && extname(filename).toLowerCase() !== `.${documentFormat}`) filename += `.${documentFormat}`;
    const mediaType = documentFormat ? PROJECT_DOCUMENT_MIME[documentFormat] : artifact.mime_type ?? "application/octet-stream";
    if (row.file_version_id) {
      const original = await this.openOriginal({ spaceId, userId }, row, versionId ?? null, visible);
      return original && { artifact, filename, mediaType, original };
    }
    if (originalFormat(row) === "pdf" && await this.isCapture(row)) {
      const original = await this.openOriginal({ spaceId, userId }, row, null, visible);
      if (!original || !("outside" in original.opened)) return null;
      const { size, read } = original.opened.outside;
      return { artifact, filename, mediaType, stream: await read(0, size - 1) };
    }
    if (!documentFormat && artifact.content) {
      return {
        artifact,
        filename,
        mediaType,
        body: Buffer.from(artifact.content, "utf8"),
      };
    }
    const file = await openArtifactPath(this.config, artifact.storage_path);
    if (!file) throw new ArtifactNotExportableError("Artifact has no inline content and no valid storage file");
    return {
      artifact,
      filename,
      mediaType,
      stream: file.createReadStream(),
    };
  }

  /**
   * A stored original for reading in Rainver, under the detail read's gate with a full body; with a Project named, the
   * Artifact must be that Project's and the reader admitted there. `versionId` opens an older version of a Project
   * document. Viewing grants no export: what cannot be shown in place is a download, and `exportable` decides those.
   */
  async openContent(
    spaceId: string, userId: string, artifactId: string, options: { projectId?: string | null; versionId?: string | null } = {},
  ): Promise<ArtifactOriginal | null> {
    const visible = await this.loadVisibleRow(spaceId, userId, artifactId, { projectId: options.projectId, includeContent: false });
    if (!visible || bodyWithheld(visible.effective_access_level)) return null;
    const row = await this.atVersion({ spaceId, userId }, visible, options.versionId ?? null);
    // A stored file that is not exportable may still be looked at; serving it tells from its bytes whether it can be (`viewOnly`).
    if (!row || (originalFormat(row) !== "pdf" && !row.exportable && !row.file_version_id)) return null;
    return this.openOriginal({ spaceId, userId }, row, options.versionId ?? null, visible);
  }

  /**
   * The row as an older version of its Project document has it: the row records the type of the newest, and a further
   * version may be of another type. Null for a version that this person cannot open here.
   */
  private async atVersion<Row extends ArtifactRow>(identity: SpaceUserIdentity, row: Row, versionId: string | null): Promise<Row | null> {
    if (!versionId || versionId === row.file_version_id) return row;
    if (!row.file_version_id || await this.isCapture(row)) return null;
    registerProjectDocumentFiles();
    const use = await authorizeFileUse(this.db, { ...identity, includeOversight: true }, { kind: "project_document", id: row.id }, versionId, row);
    if (!use) return null;
    const { mime, format } = documentType({ file_name: use.fileName, media_type: use.mediaType ?? "application/octet-stream" });
    return { ...row, mime_type: mime, canonical_format: format };
  }

  /**
   * The original of a row that passed the detail gate. An Artifact that a Source's raw capture names is its item's
   * version, so it is read through that exact version's gate (`ReaderPdfOriginals`), never around it. `visible` is the row
   * as that gate returned it: the document's site takes it for the gate's answer instead of asking the gate again.
   */
  private async openOriginal(identity: SpaceUserIdentity, row: ArtifactRow, versionId: string | null, visible: ArtifactRow): Promise<ArtifactOriginal | null> {
    let opened: OpenedPdf | null = null;
    if (await this.isCapture(row)) {
      if (versionId && versionId !== row.file_version_id) return null;
      opened = await new ReaderPdfOriginals(this.db, this.config).openCapturedArtifact(identity, row.id);
    } else if (row.file_version_id) {
      registerProjectDocumentFiles();
      const use = await authorizeFileUse(this.db, { ...identity, includeOversight: true }, { kind: "project_document", id: row.id }, versionId ?? row.file_version_id, visible);
      opened = use && { authorized: use.authorized };
    } else if (!versionId && originalFormat(row) === "pdf") {
      opened = { outside: await openStoredPdf(this.config, { storage_path: row.storage_path }) };
    }
    return opened && {
      opened, viewOnly: !row.exportable,
      recordRead: () => recordDetailRead(this.db, {
        spaceId: identity.spaceId, viewerUserId: identity.userId, resourceType: "artifact", resourceId: row.id, unlessReadWithinMinutes: CONTENT_READ_LOG_MINUTES,
      }),
    };
  }

  private async isCapture(row: ArtifactRow): Promise<boolean> {
    return row.artifact_type === "source_raw_snapshot" || (await this.db.query(
      "SELECT 1 FROM source_snapshots WHERE space_id = $1 AND artifact_id = $2 AND snapshot_type = 'raw' LIMIT 1", [row.space_id, row.id])).rows.length > 0;
  }
}

function originalFormat(artifact: ArtifactRow): keyof typeof PROJECT_DOCUMENT_MIME | null {
  if (!hasFile(artifact)) return null;
  if (artifact.mime_type === PROJECT_DOCUMENT_MIME.pdf) return "pdf";
  if (artifact.mime_type === PROJECT_DOCUMENT_MIME.docx) return "docx";
  if (artifact.mime_type && artifact.mime_type !== "application/octet-stream") return null;
  const extension = artifact.storage_path ? extname(artifact.storage_path).toLowerCase() : `.${artifact.canonical_format}`;
  return extension === ".pdf" ? "pdf" : extension === ".docx" ? "docx" : null;
}

function exportFilename(title: string): string {
  const safe = title.trim().replace(/[^\w.-]+/g, "_").slice(0, 200);
  return basename(safe || "artifact");
}
