import { artifactsApi } from '../../api/artifacts'
import { sendFromTab, tabUploads } from '../../api/tabUploads'
import { fileKind } from '../../components/file/fileKind'
import { isPdfArtifact } from '../../components/pdf/pdfArtifact'
import { notesApi, notesCollectionsApi } from '../../api/knowledge'
import { sessionEpoch } from '../../lib/sessionResidue'
import { folderRefusalMetadata, projectFoldersApi, upsertDraftReceipt, submitDraftSave, readDraftSaveResult } from '../../api/folders'
import { ApiRequestError, type RequestOptions } from '../../api/transport'
import { hoistedCollectionIds } from '../knowledge/notes-tree/model'
import { sha256Utf8 } from '../project_files/draftController'

interface StagedTextUpload {
  createKey: string
  saveKey: string
  saveOutcomeUnknown?: boolean
  draft?: { id: string; version: number }
  saveReceipt?: Awaited<ReturnType<typeof submitDraftSave>>
}

// Admission can return a bare conflict before replaying an earlier receipt.
// Only the writer's structured conflicts and validation failures prove rollback.
function isFolderWriteRefusal(error: unknown) {
  if (!(error instanceof ApiRequestError)) return false
  const failure = error.payload?.error as { domain?: string } | undefined
  return failure?.domain === 'project_folders' && (
    (error.status === 409 && error.code === 'operation_conflict' && typeof folderRefusalMetadata(error)?.code === 'string') ||
    (error.status === 422 && error.code === 'operation_invalid_input')
  )
}

/** A material original is a PDF or Word file, by its name and its first bytes. A Project document itself may be anything. */
async function isOriginal(file: File): Promise<boolean> {
  const head = new TextDecoder('latin1').decode(await file.slice(0, 1024).arrayBuffer())
  return /\.pdf$/i.test(file.name) ? head.includes('%PDF-') : /\.docx$/i.test(file.name) && head.startsWith('PK\u0003\u0004')
}

export function textUploadState() {
  return { activeFolders: new Set<string>(), attempts: new Map<string, StagedTextUpload>() }
}

/** A Project document on its way from this tab. `id` names the upload, once it has an address. */
export interface UploadingDocument { key: string; id: string | null; name: string; received: number; total: number }

export function projectDocuments(
  projectId: string,
  uploads: ReturnType<typeof textUploadState>,
  access: (write?: boolean) => Promise<RequestOptions & { spaceId: string }>,
  open: { document: (artifactId: string) => void; upload: (uploadId: string) => void },
) {
  const pageSize = 50
  const notes = {
    async listNotes(offset: number) {
      const options = await access()
      const collections = (await notesCollectionsApi.list(options)).filter(collection => !collection.is_hidden)
      const root = collections.find(collection => collection.system_role === 'project' && collection.project_id === projectId)
      const ids = root && hoistedCollectionIds(collections, root.id)
      const page = await notesApi.list({
        status: 'active', offset, limit: pageSize, project_id: projectId,
        ...(ids?.size ? { collection_ids: [...ids], include_project_notes: true } : {}),
      }, options)
      return { items: page.items.map(({ id, title, version }) => ({ id, title, version })), more: offset + page.items.length < page.total }
    },
    async createNote(title: string) {
      const options = await access(true)
      const collection = await notesCollectionsApi.ensureForProject(projectId, undefined, options)
      const note = await notesApi.create({ title, collection_id: collection.id, primary_project_id: projectId }, undefined, await access(true))
      return { id: note.id, title: note.title, version: note.version }
    },
  }
  const files = {
    async listOriginals(offset: number) {
      const options = await access()
      const page = await artifactsApi.list({
        documents_only: true, project_id: projectId, offset, limit: pageSize,
      }, options)
      return {
        items: page.items.map(artifact => ({
          id: artifact.id, title: artifact.title, canOpen: artifact.exportable,
          canRead: isPdfArtifact(artifact) || (artifact.has_file && fileKind(artifact.mime_type) !== null),
          cover: artifact.has_cover ? artifactsApi.coverAddress(artifact.id, { project_id: projectId }, options.spaceId) : null,
        })),
        more: offset + page.items.length < page.total,
      }
    },
    async uploadOriginal(file: File, key: string) {
      if (!await isOriginal(file)) throw new ApiRequestError('File does not match the selected document format', 422)
      const { spaceId } = await access(true)
      // It goes on when this page is left, so that the file can be read meanwhile. The server decides again when it is saved.
      // The page that called keeps the file and says what went wrong, so a failed one is not kept here for it.
      const receipt = await sendFromTab({ key, file, spaceId, target: { kind: 'project_document', project_id: projectId } })
        .catch((error: unknown) => { tabUploads.forget(key); throw error })
      return { artifact_id: receipt.use.id }
    },
    /** Tells which documents this tab is still sending to the Project, at once and on every change. */
    watchUploads(listener: (uploads: UploadingDocument[]) => void): () => void {
      const tell = () => listener(tabUploads.current()
        .filter(({ target, error, state }) => target.kind === 'project_document' && target.project_id === projectId && !error && !state?.receipt)
        .map(({ key, file, state }) => ({ key, id: state?.upload_id ?? null, name: file.name, received: state?.received_bytes ?? 0, total: file.size })))
      tell()
      return tabUploads.subscribe(tell)
    },
    /** Opens a document, or one that is still on its way, in Rainver's own viewer, which checks access again. */
    readOriginal: open.document,
    readUpload: open.upload,
    async downloadOriginal(artifactId: string) {
      await artifactsApi.export(artifactId, { project_id: projectId }, await access())
    },
    async listFolders(offset: number) {
      const page = await projectFoldersApi.list(projectId, { status: 'active', offset: String(offset), limit: String(pageSize) }, await access())
      return { items: page.items.map(({ id, name }) => ({ id, name })), more: offset + page.items.length < page.total }
    },
    async listFiles(folderId: string, path: string, offset: number) {
      const node = await projectFoldersApi.tree(projectId, folderId, path, offset, await access())
      return {
        items: (node.children ?? []).map(({ name, path, type }) => ({ name, path, type })),
        next: node.next_offset,
      }
    },
    async uploadText(folderId: string, directory: string, file: File) {
      // The Files panel can unmount and reopen while its first callback is pending.
      if (uploads.activeFolders.has(folderId)) throw new Error('upload_in_progress')
      uploads.activeFolders.add(folderId)
      try {
        return await uploadText(folderId, directory, file)
      } finally {
        uploads.activeFolders.delete(folderId)
      }
    },
  }

  async function uploadText(folderId: string, directory: string, file: File) {
    if (file.size > 1_048_576 || /[/\\]/u.test(file.name) || !file.name) throw new Error('unsupported_file')
    const bytes = await file.arrayBuffer()
    let original: string
    try {
      original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw new Error('unsupported_file')
    }
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(original) || /\r(?!\n)/u.test(original)) throw new Error('unsupported_file')
    const crlf = original.includes('\r\n')
    if (crlf && /(?<!\r)\n/u.test(original)) throw new Error('unsupported_file')
    const path = directory === '.' ? file.name : `${directory}/${file.name}`
    const content = original.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n')
    const hash = await sha256Utf8(content)
    const options = await access(true)
    const preserveBom = original.startsWith('\uFEFF')
    const lineEnding = crlf ? 'crlf' : original.includes('\n') ? 'lf' : 'none'
    const identity = JSON.stringify([options.spaceId, folderId, path, hash, preserveBom, lineEnding])
    let staged = uploads.attempts.get(identity)
    if (!staged) {
      staged = { createKey: crypto.randomUUID(), saveKey: crypto.randomUUID() }
      uploads.attempts.set(identity, staged)
    }
    if (!staged.draft) {
      try {
        staged.draft = await upsertDraftReceipt(projectId, folderId, {
          workspace_location_id: null, target_kind: 'new', relative_path: path,
          base_exists: false, base_sha256: null, expected_version: null,
          content, content_sha256: hash, byte_size: new TextEncoder().encode(content).length,
          source_encoding: 'utf8', preserve_bom: preserveBom, line_ending_mode: lineEnding,
        }, staged.createKey, options)
      } catch (error) {
        if (isFolderWriteRefusal(error)) {
          uploads.attempts.delete(identity)
        }
        throw error
      }
    }
    const saveOptions = await access(true)
    const epoch = sessionEpoch()
    if (!staged.saveReceipt) {
      try {
        staged.saveReceipt = await submitDraftSave(projectId, folderId, staged.draft.id, staged.draft.version,
          false, staged.saveKey, saveOptions)
      } catch (error) {
        if (isFolderWriteRefusal(error)) {
          if (folderRefusalMetadata(error)?.code === 'draft_version_conflict') uploads.attempts.delete(identity)
          else staged.saveKey = crypto.randomUUID()
          staged.saveOutcomeUnknown = false
        } else if (!staged.saveOutcomeUnknown && error instanceof ApiRequestError &&
          error.status === 404 && error.code === 'operation_not_found') {
          // First submission against an expired or inaccessible draft. Restage create-only.
          uploads.attempts.delete(identity)
        } else {
          // A later masked 404 can also hide a committed receipt after authority changes.
          staged.saveOutcomeUnknown = true
        }
        throw error
      }
    }
    try {
      const result = await readDraftSaveResult(staged.saveReceipt, epoch, saveOptions.signal)
      uploads.attempts.delete(identity)
      return result.path
    } catch (error) {
      const refusal = folderRefusalMetadata(error)
      if (refusal?.io_status === 'failed') {
        if (refusal.code === 'draft_version_conflict') uploads.attempts.delete(identity)
        else {
          staged.saveReceipt = undefined
          staged.saveKey = crypto.randomUUID()
          staged.saveOutcomeUnknown = false
        }
      }
      throw error
    }
  }
  return { notes, files }
}
