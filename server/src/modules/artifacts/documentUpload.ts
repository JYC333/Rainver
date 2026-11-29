import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import {
  PROJECT_DOCUMENT_MAX_BYTES, PROJECT_DOCUMENT_MIME,
  type OperationInput, type RegisteredSystemActionDefinition,
} from '@rainver/protocol';
import type { ServerConfig } from '../../config.js';
import { visitZipDirectory } from '../archives/zip.js';
import { assertProjectReadable, assertProjectReadableLocked, assertProjectWriter, assertProjectWriterForMutation, lockActiveProjectForMutation } from '../projects/access.js';
import { HttpError } from '../routeUtils/common.js';
import { hidden, markedRefusal } from '../systemActions/operations/errors.js';
import type { OperationRegistration } from '../systemActions/operations/types.js';
import { insertArtifactRow } from './reviewArtifactWriter.js';

type Input = OperationInput<'artifact.document.upload'>;

/** Unlocked preflight for the streaming route, repeated under the write fence by the operation. */
export async function assertDocumentUploadTarget(
  db: Parameters<typeof assertProjectReadable>[0], spaceId: string, projectId: string, person: string,
) {
  try {
    await assertProjectReadable(db, spaceId, projectId, person);
    await assertProjectWriter(db, spaceId, projectId, person, { allowArchived: false });
  } catch (error) {
    if (error instanceof HttpError && [403, 404].includes(error.statusCode)) throw new HttpError(404, 'Project not found');
    throw error;
  }
}

export function documentUploadRegistration(
  config: Pick<ServerConfig, 'artifactStorageRoot'>,
  definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>,
): OperationRegistration {
  return {
    definition: definitions.get('artifact.document.upload')!,
    successStatus: 201,
    async resolve(_db, raw, actor) {
      const { project_id } = raw as Input;
      return {
        authority: `artifact-document:${actor.space_id}:${project_id}:${actor.principal.id}`,
        targets: { project_id }, resourceType: 'project', resourceId: project_id,
      };
    },
    async authorize(db, raw, actor) {
      const { project_id } = raw as Input;
      const person = actor.on_behalf_of_user_id;
      if (!person) throw hidden();
      try {
        await assertDocumentUploadTarget(db, actor.space_id, project_id, person);
        await lockActiveProjectForMutation(db, actor.space_id, project_id);
        await assertProjectReadableLocked(db, actor.space_id, project_id, person);
        await assertProjectWriterForMutation(db, actor.space_id, project_id, person);
      } catch (error) {
        if (error instanceof HttpError && [403, 404].includes(error.statusCode)) throw hidden();
        throw error;
      }
    },
    async authorizeResult(db, raw, actor) {
      const { artifact_id } = raw as { artifact_id: string };
      const result = await db.query<{ project_id: string }>(
        "SELECT project_id FROM artifacts WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND artifact_type='project_document'",
        [artifact_id, actor.space_id, actor.on_behalf_of_user_id],
      );
      const project = result.rows[0];
      if (!project) throw hidden();
      try {
        await assertProjectReadable(db, actor.space_id, project.project_id, actor.on_behalf_of_user_id!);
      } catch (error) {
        if (error instanceof HttpError && error.statusCode === 404) throw hidden();
        throw error;
      }
    },
    async execute(db, raw, actor) {
      const input = raw as Input;
      const format = extname(input.filename).slice(1).toLowerCase() as keyof typeof PROJECT_DOCUMENT_MIME;
      const bytes = Buffer.from(input.content_base64, 'base64');
      if (bytes.length > PROJECT_DOCUMENT_MAX_BYTES || bytes.toString('base64') !== input.content_base64 ||
          !matchesFormat(bytes, format)) {
        throw new HttpError(422, 'File does not match the selected document format');
      }
      const id = randomUUID();
      const storagePath = `project-documents/${id}.${format}`;
      const path = resolve(config.artifactStorageRoot, storagePath);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const file = await open(path, 'wx', 0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await insertArtifactRow(db, {
          id, storagePath, content: null, artifactType: 'project_document',
          title: input.filename, metadata: { size_bytes: bytes.length },
          canonicalFormat: format, mimeType: PROJECT_DOCUMENT_MIME[format],
          spaceId: actor.space_id, ownerUserId: actor.on_behalf_of_user_id!,
          projectId: input.project_id, visibility: 'private',
        });
      } catch (error) {
        await unlink(path).catch(() => undefined);
        throw error;
      }
      return { artifact_id: id };
    },
    classifyError: error => error instanceof HttpError ? markedRefusal(error, 'artifacts') : undefined,
  };
}

// Read the ZIP directory only. Uploaded originals are never unpacked or rendered by the server.
function matchesFormat(bytes: Buffer, format: keyof typeof PROJECT_DOCUMENT_MIME): boolean {
  if (format === 'pdf') return bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  if (bytes.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') return false;
  const entries = new Set<string>();
  try {
    visitZipDirectory(bytes, entry => entries.add(entry.name));
    return entries.has('[Content_Types].xml') && entries.has('word/document.xml');
  } catch {
    return false;
  }
}
