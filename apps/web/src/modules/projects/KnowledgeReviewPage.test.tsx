import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { notesApi } from '../../api/client'
import type { NoteSummary } from '../../types/api'
import KnowledgeReviewPage from './KnowledgeReviewPage'

vi.mock('../../api/client', () => ({
  agentsApi: { list: vi.fn().mockResolvedValue([]) },
  experimentsApi: { listDefinitions: vi.fn().mockResolvedValue([]) },
  inquiryApi: { listThreads: vi.fn().mockResolvedValue([]) },
  knowledgePromotionApi: {
    summary: vi.fn().mockResolvedValue({ summary: 'Ready for review' }),
    openPacket: vi.fn().mockResolvedValue({ id: 'packet', candidates: [] }),
  },
  notesApi: { list: vi.fn() },
}))

it('offers active project notes beyond the first page as extraction sources', async () => {
  const note = (index: number): NoteSummary => ({
    id: `note-${index}`, title: `Note ${index}`, space_id: 'space-1',
    excerpt: null, status: 'active', content_format: 'prosemirror_json', primary_project_id: 'project-1',
    project_role: null, role_project_id: null, placements: [], version: 1, content_hash: null,
    updated_by_user_id: null, updated_by_run_id: null, created_at: '', updated_at: '',
  })
  vi.mocked(notesApi.list)
    .mockResolvedValueOnce({ items: Array.from({ length: 100 }, (_, index) => note(index + 1)), total: 101, limit: 100, offset: 0 })
    .mockResolvedValueOnce({ items: [note(101)], total: 101, limit: 100, offset: 100 })

  render(
    <MemoryRouter initialEntries={['/projects/project-1/review']}>
      <Routes><Route path="/projects/:projectId/review" element={<KnowledgeReviewPage />} /></Routes>
    </MemoryRouter>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Extraction source type' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Note' }))
  fireEvent.click(screen.getByRole('button', { name: 'Extraction source' }))
  expect(await screen.findByRole('option', { name: 'Note 101' })).toBeInTheDocument()
  expect(notesApi.list).toHaveBeenLastCalledWith({ project_id: 'project-1', status: 'active', limit: 100, offset: 100 })
})
