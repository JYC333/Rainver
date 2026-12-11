import { PROJECT_DOCUMENT_MAX_BYTES } from '@rainver/protocol'
import { artifactsApi } from '../../api/artifacts'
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

export function textUploadState() {
  return { activeFolders: new Set<string>(), attempts: new Map<string, StagedTextUpload>() }
}

export function projectDocuments(
  projectId: string,
  uploads: ReturnType<typeof textUploadState>,
  access: (write?: boolean) => Promise<RequestOptions & { spaceId: string }>,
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
      const page = await artifactsApi.list({
        documents_only: true, project_id: projectId, offset, limit: pageSize,
      }, await access())
      return {
        items: page.items.map(({ id, title, exportable }) => ({
          id, title, canOpen: exportable,
        })),
        more: offset + page.items.length < page.total,
      }
    },
    async uploadOriginal(file: File, key: string) {
      if (file.size > PROJECT_DOCUMENT_MAX_BYTES) throw new ApiRequestError("Document exceeds the upload limit", 413)
      return artifactsApi.uploadDocument(projectId, file, key, await access(true))
    },
    async openOriginal(artifactId: string) {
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
