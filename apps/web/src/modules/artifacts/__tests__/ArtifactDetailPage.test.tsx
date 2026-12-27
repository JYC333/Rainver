import type { ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ArtifactDetailPage from '../ArtifactDetailPage'
import { ApiRequestError, artifactsApi } from '../../../api/client'
import type { FileSource } from '../../../api/fileContent'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1', activeSpaceName: 'Research Space' }) }))
vi.mock('../../../core/spaceNav', async () => {
  const { Link } = await import('react-router-dom')
  return { SpaceLink: ({ to, children, ...props }: { to: string; children: ReactNode }) => <Link to={to} {...props}>{children}</Link> }
})
vi.mock('../../../components/ContentAccessControl', () => ({ ContentAccessControl: () => <button>Permissions</button> }))
vi.mock('../../../api/client', async importOriginal => {
  const { ApiRequestError, artifactsApi } = await importOriginal<typeof import('../../../api/client')>()
  return { ApiRequestError, artifactsApi: { get: vi.fn(), export: vi.fn(), contentPath: artifactsApi.contentPath } }
})
const fetch = vi.fn<typeof globalThis.fetch>()
/** What the server says about a file it is asked to show in place. */
const served = (type: string, inline = true) => new Response(null, { headers: { 'Content-Type': type, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="a"` } })
vi.mock('../../../components/pdf/PdfViewer', () => ({ PdfViewer: ({ documentKey, label, source, pageLink, onDownload }: { documentKey: string; pageLink: (page: number) => string; label: string; source: FileSource; onDownload?: () => void }) =>
  <div data-testid="pdf-viewer" data-key={documentKey} data-link={pageLink(4)}>{label}<button onClick={() => void source.byteLength(new AbortController().signal).catch(() => {})}>load</button>{onDownload && <button onClick={onDownload}>Download PDF</button>}</div> }))
vi.mock('../../../components/pdf/PdfReader', async () => {
  const { PdfViewer } = await import('../../../components/pdf/PdfViewer')
  return { PdfReader: ({ versionId, annotationId, annotationLink, confirmAccess, ...viewer }: import('../../../components/pdf/PdfReader').PdfReaderProps) =>
    <div data-testid="pdf-reader" data-version={versionId} data-annotation={annotationId ?? ''} data-link={annotationLink?.('note', 'open-version')}><PdfViewer {...viewer} />
      <button onClick={event => { const button = event.currentTarget; void confirmAccess().then(reads => { button.textContent = reads ? 'may read' : 'may not read' }) }}>ask</button></div> }
})

describe('ArtifactDetailPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', fetch)
    fetch.mockImplementation(async () => served('application/pdf'))
    vi.mocked(artifactsApi.get).mockResolvedValue({
      id: 'archive-1', space_id: 'space-1', run_id: 'run-1', proposal_id: null,
      artifact_type: 'research_report.archive.v1', surface_role: 'system_archive', title: 'Research report archive', mime_type: 'application/json',
      exportable: true, preview: false, storage_ref: null, storage_path: null, has_inline_content: true, has_file: false,
      content: '{"summary":"This must not be rendered"}', project_id: 'project-1', project_folder_id: null,
      created_at: '2026-07-19T00:00:00.000Z', updated_at: '2026-07-19T01:00:00.000Z',
    })
  })

  it('shows only source, permission and export information for a system archive', async () => {
    render(<MemoryRouter initialEntries={['/artifacts/archive-1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    expect(await screen.findByText('Research report archive')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View source work' })).toHaveAttribute('href', '/runs/run-1')
    expect(document.body.textContent).not.toMatch(/archive-1|run-1|system.archive|\bRun\b/)
    expect(screen.getByRole('button', { name: 'Permissions' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument()
    expect(screen.queryByText('This must not be rendered')).not.toBeInTheDocument()
  })

  it('clears the stale artifact when export reports revoked access', async () => {
    vi.mocked(artifactsApi.export).mockRejectedValue(new ApiRequestError('Access denied', 404))
    render(<MemoryRouter initialEntries={['/artifacts/archive-1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    const button = await screen.findByRole('button', { name: 'Export' })
    vi.mocked(artifactsApi.get).mockRejectedValue(new ApiRequestError('Access denied', 404))
    fireEvent.click(button)
    expect(await screen.findByText('Artifact not found or not accessible.')).toBeInTheDocument()
    expect(screen.queryByText('Research report archive')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Export' })).not.toBeInTheDocument()
  })

  it('refreshes a downgraded artifact to readable summary metadata with export disabled', async () => {
    vi.mocked(artifactsApi.export).mockRejectedValue(Object.assign(new Error('Access denied'), { status: 404 }))
    render(<MemoryRouter initialEntries={['/artifacts/archive-1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    const button = await screen.findByRole('button', { name: 'Export' })
    const initial = await vi.mocked(artifactsApi.get).mock.results[0]!.value
    vi.mocked(artifactsApi.get).mockResolvedValue({ ...initial, exportable: false, content: null })
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled())
    await screen.findByText('Research report archive')
    expect(screen.getByRole("status")).toHaveTextContent('This artifact is no longer available to export.')
    expect(screen.getByText('Research report archive')).toBeInTheDocument()
  })

  it('reports the failed attempt while allowing another export', async () => {
    vi.mocked(artifactsApi.export).mockRejectedValueOnce(new ApiRequestError('Access denied', 404))
    render(<MemoryRouter initialEntries={['/artifacts/archive-1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
    await waitFor(() => expect(artifactsApi.get).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('button', { name: 'Export' })).toBeEnabled()
    expect(screen.getByText('Export failed. The artifact could not be downloaded.')).toBeVisible()
  })

  it('allows only one export while the download is pending', async () => {
    let finish!: () => void
    vi.mocked(artifactsApi.export).mockReturnValue(new Promise(resolve => { finish = () => resolve(undefined) }))
    render(<MemoryRouter initialEntries={['/artifacts/archive-1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    const button = await screen.findByRole('button', { name: 'Export' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(button).toBeDisabled()
    expect(artifactsApi.export).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(button).toBeEnabled()
  })

  it('ignores an old export rejection after navigating to another artifact', async () => {
    let reject!: (reason: Error) => void
    vi.mocked(artifactsApi.export).mockReturnValue(new Promise((_resolve, fail) => { reject = fail }))
    const router = createMemoryRouter([{ path: '/artifacts/:artifactId', element: <ArtifactDetailPage /> }], { initialEntries: ['/artifacts/archive-1'] })
    render(<RouterProvider router={router} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
    const initial = await vi.mocked(artifactsApi.get).mock.results[0]!.value
    vi.mocked(artifactsApi.get).mockResolvedValue({ ...initial, id: 'archive-2', title: 'Current archive' })
    await act(async () => { await router.navigate('/artifacts/archive-2') })
    expect(await screen.findByText('Current archive')).toBeInTheDocument()
    await act(async () => { reject(Object.assign(new Error('Access denied'), { status: 404 })) })
    expect(screen.getByText('Current archive')).toBeInTheDocument()
    expect(artifactsApi.get).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/available to export|could not be downloaded/)).not.toBeInTheDocument()
  })

  it('distinguishes an unavailable detail read from an inaccessible artifact', async () => {
    vi.mocked(artifactsApi.get).mockRejectedValue(new Error('Service unavailable'))
    render(<MemoryRouter initialEntries={['/artifacts/archive-1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('Artifact unavailable: Service unavailable')
    expect(screen.queryByText('Artifact not found.')).not.toBeInTheDocument()
  })

  describe('a Project PDF', () => {
    const at = (query: string) => {
      const router = createMemoryRouter([{ path: '/artifacts/:artifactId', element: <ArtifactDetailPage /> }], { initialEntries: [`/artifacts/pdf-1?${query}`] })
      render(<RouterProvider router={router} />)
      return router
    }
    beforeEach(async () => {
      const base = await artifactsApi.get('any'); vi.mocked(artifactsApi.get).mockClear()
      vi.mocked(artifactsApi.get).mockImplementation(async (_id, params) => ({ ...base, id: 'pdf-1', artifact_type: 'project_document', mime_type: 'application/pdf', storage_path: 'documents/a.pdf', has_file: true, title: `Paper of ${params?.project_id}` }))
    })

    it('reads, shows and downloads within its Project, and says when it may not be exported', async () => {
      vi.mocked(artifactsApi.export).mockRejectedValue(new ApiRequestError('Not found', 404))
      at('project_id=p1')
      fireEvent.click(await screen.findByRole('button', { name: 'load' }))
      expect(fetch.mock.lastCall![0]).toBe('/api/v1/artifacts/pdf-1/content?project_id=p1&disposition=inline')
      expect(fetch.mock.lastCall![1]!.headers).toMatchObject({ Range: 'bytes=0-65535', 'X-Rainver-Space-Id': 'space-1' })
      expect(artifactsApi.get).toHaveBeenCalledWith('pdf-1', { project_folder_id: undefined, project_id: 'p1' })
      const shown = await vi.mocked(artifactsApi.get).mock.results[0]!.value
      vi.mocked(artifactsApi.get).mockResolvedValue({ ...shown, exportable: false })
      fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }))
      expect(await screen.findByText(/not available to export/)).toBeVisible()
      expect(artifactsApi.export).toHaveBeenCalledWith('pdf-1', { project_folder_id: undefined, project_id: 'p1' })
      expect(screen.getByTestId('pdf-viewer')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Download PDF' })).not.toBeInTheDocument()
    })

    it('opens and downloads the version its address names, and keeps it in a page link', async () => {
      const router = at('project_id=p1&version=v1')
      const expected = { project_id: 'p1', version_id: 'v1' }
      fireEvent.click(await screen.findByRole('button', { name: 'load' }))
      expect(fetch.mock.lastCall![0]).toBe('/api/v1/artifacts/pdf-1/content?project_id=p1&version_id=v1&disposition=inline')
      expect(screen.getByTestId('pdf-viewer')).toHaveAttribute('data-key', 'pdf-1:v1')
      expect(new URL(screen.getByTestId('pdf-viewer').dataset.link!, 'https://x.test').search).toBe('?project_id=p1&version=v1&page=4')
      fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }))
      expect(artifactsApi.export).toHaveBeenCalledWith('pdf-1', { project_folder_id: undefined, ...expected })
      await act(async () => { await router.navigate('/artifacts/pdf-1?project_id=p1') })
      expect(await screen.findByTestId('pdf-viewer')).toHaveAttribute('data-key', 'pdf-1:')
    })

    it('keeps annotations with the version that is open, the newest one when the address names none, and links to them there', async () => {
      const first = at('project_id=p1&version=v1&annotation=mark-1')
      const named = await screen.findByTestId('pdf-reader')
      expect([named.dataset.version, named.dataset.annotation]).toEqual(['v1', 'mark-1'])
      expect(Object.fromEntries(new URL(named.dataset.link!, 'https://x.test').searchParams)).toEqual({ project_id: 'p1', version: 'open-version', annotation: 'note' })
      fetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
      fireEvent.click(screen.getByRole('button', { name: 'ask' }))
      expect(await screen.findByRole('button', { name: 'may not read' })).toBeInTheDocument()
      expect(screen.queryByTestId('pdf-reader')).toBeInTheDocument()
      vi.mocked(artifactsApi.get).mockResolvedValue({ ...await vi.mocked(artifactsApi.get).mock.results[0]!.value, file_version_id: 'v7' })
      await act(async () => { await first.navigate('/artifacts/pdf-1?project_id=p1') })
      expect(await screen.findByTestId('pdf-reader')).toHaveAttribute('data-version', 'v7')
    })

    it('drops one Project\'s copy at once when the same file is opened from another', async () => {
      const router = at('project_id=p1')
      expect(await screen.findByTestId('pdf-viewer')).toHaveTextContent('Paper of p1')
      let finish!: (value: never) => void
      vi.mocked(artifactsApi.get).mockReturnValue(new Promise(resolve => { finish = resolve }))
      const other = { ...await vi.mocked(artifactsApi.get).mock.results[0]!.value, title: 'Paper of p2' }
      await act(async () => { await router.navigate('/artifacts/pdf-1?project_id=p2') })
      expect(screen.queryByTestId('pdf-viewer')).not.toBeInTheDocument()
      await act(async () => finish(other as never))
      expect(await screen.findByTestId('pdf-viewer')).toHaveTextContent('Paper of p2')
    })

    it.each([
      ['/spaces/space-1/projects/p1/documents', true],
      ['/spaces/space-1/applications/projects/p1/documents?tab=files', true],
      ['/spaces/space-2/projects/p1/documents', false],
      ['/spaces/space-1/projects/p10/documents', false],
      ['/spaces/space-1/applications/projects/p2/documents', false],
      ['/spaces/space-1/projects/p1/../../../../admin', false],
      ['https://elsewhere.test/spaces/space-1/projects/p1/', false],
    ])('goes back to %s only from its own Space and Project: %s', async (returnTo, allowed) => {
      at(new URLSearchParams({ project_id: 'p1', returnTo }).toString())
      await screen.findByTestId('pdf-viewer')
      const back = screen.queryByRole('link', { name: 'Artifacts' })
      if (allowed) expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toContain(returnTo)
      else expect(back).toHaveAttribute('href', '/artifacts')
    })
  })

  describe('a stored file of another type', () => {
    const open = async (mime: string | null, exportable = true) => {
      const base = await artifactsApi.get('any')
      vi.mocked(artifactsApi.get).mockResolvedValue({ ...base, id: 'file-1', artifact_type: 'project_document', mime_type: mime, has_file: true, exportable, title: 'A file' })
      render(<MemoryRouter initialEntries={['/artifacts/file-1?project_id=p1']}><Routes><Route path="/artifacts/:artifactId" element={<ArtifactDetailPage/>}/></Routes></MemoryRouter>)
    }

    it.each([['image/png', 'img'], ['audio/mpeg', 'audio'], ['video/mp4', 'video']])('shows %s in the page, by what the server found', async (type, tag) => {
      fetch.mockImplementation(async () => served(type))
      await open('application/octet-stream')
      await screen.findByRole('region', { name: 'A file' })
      expect(document.querySelector(tag)).toHaveAttribute('src', '/api/v1/artifacts/file-1/content?project_id=p1&disposition=inline&space_id=space-1')
      expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD'])
      expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled()
    })

    it('offers no download of a file that may only be looked at', async () => {
      fetch.mockImplementation(async () => served('image/png'))
      await open('image/png', false)
      await screen.findByRole('region', { name: 'A file' })
      expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument()
    })

    it('leaves everything else to a download, with its details', async () => {
      fetch.mockImplementation(async () => served('application/octet-stream', false))
      await open('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
      expect(await screen.findByText(/cannot be shown here/)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled()
      expect(document.querySelector('iframe, object, embed')).toBeNull()
    })
  })
})
