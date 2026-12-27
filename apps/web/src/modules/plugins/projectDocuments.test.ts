// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { projectDocuments, textUploadState } from './projectDocuments'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
})
const receipt = (data: object) => json({ status: 'succeeded', data: {
  project_id: 'project', space_id: 'space', folder_id: 'folder', ...data,
} })

afterEach(() => vi.unstubAllGlobals())

it.each(['folder_io_busy', 'folder_io_needs_attention', 'failed'])('retries the exact version after a definitive %s refusal', async reason => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(receipt({ id: 'draft', version: 7 }))
  if (reason !== 'failed') {
    fetch.mockResolvedValueOnce(json({ error: { code: 'operation_conflict', domain: 'project_folders', metadata: { code: reason } } }, 409))
  } else {
    fetch.mockResolvedValueOnce(receipt({ id: 'first' }))
      .mockResolvedValueOnce(json({ status: 'failed', error: { code: 'folder_job_cancelled' } }))
  }
  fetch.mockResolvedValueOnce(receipt({ id: 'second' }))
    .mockResolvedValueOnce(json({ status: 'succeeded', result: { kind: 'save_draft', path: 'sample.txt' } }))
  vi.stubGlobal('fetch', fetch)

  const { files } = projectDocuments('project', textUploadState(), async () => ({ spaceId: 'space' }), { document: vi.fn(), upload: vi.fn() })
  const file = new File(['sample'], 'sample.txt')
  await expect(files.uploadText('folder', '.', file)).rejects.toMatchObject({ status: 409 })
  await expect(files.uploadText('folder', '.', file)).resolves.toBe('sample.txt')

  const posts = fetch.mock.calls.filter(([, init]) => init?.method === 'POST')
  expect(posts.map(([url]) => String(url).split('/').pop())).toEqual([
    'project.folder.draft.upsert', 'project.folder.draft.save', 'project.folder.draft.save',
  ])
  expect(new Set(posts.map(([, init]) => new Headers(init?.headers).get('Idempotency-Key'))).size).toBe(3)
  for (const [, init] of posts.slice(1)) {
    expect(JSON.parse(String(init?.body))).toMatchObject({ draft_id: 'draft', draft_version: 7 })
  }
})

function syntheticUpload() {
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetch)
  const { files } = projectDocuments('project', textUploadState(), async () => ({ spaceId: 'space' }), { document: vi.fn(), upload: vi.fn() })
  const file = new File(['synthetic text'], 'sample.txt')
  return {
    fetch,
    upload: () => files.uploadText('folder', '.', file),
    posts: () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => ({
      action: String(url).split('/').pop(),
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: JSON.parse(String(init?.body)),
    })),
  }
}

const saved = () => json({ status: 'succeeded', result: { kind: 'save_draft', path: 'sample.txt' } })
const missing = () => json({ error: { code: 'operation_not_found', domain: 'operations' } }, 404)
const changed = { code: 'draft_version_conflict', current_draft_id: 'other', current_version: 8 }

it('recovers from a cached create quota refusal on the next manual upload', async () => {
  const { fetch, upload, posts } = syntheticUpload()
  fetch.mockResolvedValueOnce(json({ error: { domain: 'project_folders', code: 'operation_invalid_input',
    metadata: { code: 'draft_quota_exceeded', used_bytes: 100, requested_bytes: 14, limit_bytes: 100 },
  } }, 422))
  await expect(upload()).rejects.toMatchObject({ status: 422 })
  expect(posts()).toHaveLength(1)
  fetch.mockResolvedValueOnce(receipt({ id: 'new', version: 1 }))
    .mockResolvedValueOnce(receipt({ id: 'job' })).mockResolvedValueOnce(saved())
  await expect(upload()).resolves.toBe('sample.txt')
  const [first, retry, save] = posts()
  expect(retry.key).not.toBe(first.key)
  expect(retry.body).toEqual(first.body)
  expect(retry.body).toMatchObject({ target_kind: 'new', expected_version: null, base_exists: false, base_sha256: null })
  expect(save.body).toMatchObject({ draft_id: 'new', draft_version: 1 })
})

it.each(['expired', 'version conflict', 'worker version conflict'])('restages create-only after %s', async reason => {
  const { fetch, upload, posts } = syntheticUpload()
  fetch.mockResolvedValueOnce(receipt({ id: 'old', version: 7 }))
  if (reason === 'expired') fetch.mockResolvedValueOnce(missing())
  else if (reason === 'version conflict') fetch.mockResolvedValueOnce(json({ error: {
    domain: 'project_folders', code: 'operation_conflict', metadata: changed,
  } }, 409))
  else fetch.mockResolvedValueOnce(receipt({ id: 'first-job' }))
    .mockResolvedValueOnce(json({ status: 'failed', error: { code: changed.code, metadata: changed } }))
    .mockResolvedValueOnce(json({ id: 'other', version: 8 }))
  await expect(upload()).rejects.toThrow()
  expect(posts()).toHaveLength(2)
  fetch.mockResolvedValueOnce(receipt({ id: 'new', version: 1 }))
    .mockResolvedValueOnce(receipt({ id: 'second-job' })).mockResolvedValueOnce(saved())
  await expect(upload()).resolves.toBe('sample.txt')
  const attempts = posts()
  expect(new Set(attempts.map(post => post.key)).size).toBe(4)
  expect(attempts[2].body).toEqual(attempts[0].body)
  expect(attempts[2].body).toMatchObject({ target_kind: 'new', expected_version: null, base_exists: false })
  expect(attempts[3].body).toMatchObject({ draft_id: 'new', draft_version: 1 })
})

it('retains an ambiguous save key through masked replay and polls only the accepted intent', async () => {
  const { fetch, upload, posts } = syntheticUpload()
  fetch.mockResolvedValueOnce(receipt({ id: 'draft', version: 7 })).mockRejectedValueOnce(new TypeError('network'))
  await expect(upload()).rejects.toThrow('network')
  fetch.mockResolvedValueOnce(missing())
  await expect(upload()).rejects.toMatchObject({ status: 404 })
  fetch.mockResolvedValueOnce(receipt({ id: 'original' })).mockResolvedValueOnce(missing())
  await expect(upload()).rejects.toMatchObject({ status: 404 })
  fetch.mockResolvedValueOnce(json({ status: 'needs_attention' }))
  await expect(upload()).rejects.toMatchObject({ status: 409 })
  fetch.mockResolvedValueOnce(saved())
  await expect(upload()).resolves.toBe('sample.txt')
  const [, save, ...retries] = posts()
  expect(retries).toEqual([save, save])
  expect(fetch.mock.calls.slice(-3).map(([url]) => String(url).split('/').pop())).toEqual(Array(3).fill('original'))
})

it('keeps the create key when admission hides an earlier unknown outcome', async () => {
  const { fetch, upload, posts } = syntheticUpload()
  fetch.mockRejectedValueOnce(new TypeError('network'))
  await expect(upload()).rejects.toThrow('network')
  fetch.mockResolvedValueOnce(json({ error: { domain: 'project_folders', code: 'operation_conflict', metadata: {} } }, 409))
  await expect(upload()).rejects.toMatchObject({ status: 409 })
  fetch.mockResolvedValueOnce(receipt({ id: 'original', version: 7 }))
    .mockResolvedValueOnce(receipt({ id: 'job' })).mockResolvedValueOnce(saved())
  await expect(upload()).resolves.toBe('sample.txt')
  const [first, replay, recovered, save] = posts()
  expect([replay, recovered]).toEqual([first, first])
  expect(save.body).toMatchObject({ draft_id: 'original', draft_version: 7 })
})

it('uploads a PDF or Word original as a Project document, and refuses another file before sending it', async () => {
  const use = { kind: 'project_document', id: 'document' }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(receipt({ upload_id: 'up', chunk_bytes: 1024 }))
    .mockResolvedValueOnce(json({ state: 'committed', receipt: { use } }))
  vi.stubGlobal('fetch', fetch)
  const { files } = projectDocuments('project', textUploadState(), async () => ({ spaceId: 'space' }), { document: vi.fn(), upload: vi.fn() })
  for (const wrong of [new File(['plain'], 'a.pdf'), new File(['%PDF-1.7'], 'a.docx'), new File(['%PDF-1.7'], 'a.txt'), new File([], 'a.pdf')]) {
    await expect(files.uploadOriginal(wrong, 'key')).rejects.toMatchObject({ status: 422 })
  }
  expect(fetch).not.toHaveBeenCalled()
  await expect(files.uploadOriginal(new File(['PK\u0003\u0004'], 'a.docx'), 'key')).resolves.toEqual({ artifact_id: 'document' })
  const [url, init] = fetch.mock.calls[0]!
  expect(String(url)).toMatch(/\/actions\/file\.upload\.begin$/)
  expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('key')
  expect(JSON.parse(String(init?.body))).toMatchObject({ file_name: 'a.docx', target: { kind: 'project_document', project_id: 'project' } })
})
