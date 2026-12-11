import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { sourcesApi } from '../../../api/client'
import { ProjectSourceSignals } from './ProjectSourceSignals'

vi.mock('../../../api/client', () => ({
  sourcesApi: { evidence: vi.fn(), postProcessingDecisions: vi.fn().mockResolvedValue({ items: [] }) },
  readerApi: { listByProject: vi.fn().mockResolvedValue({ items: [] }) },
}))

it('retries only the section whose read failed', async () => {
  vi.mocked(sourcesApi.evidence)
    .mockRejectedValueOnce(new Error('Evidence unavailable'))
    .mockResolvedValueOnce({ items: [], total: 0, limit: 5, offset: 0 })
  render(<ProjectSourceSignals projectId="project" channels={[]} />)
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('Evidence unavailable')
  expect(screen.queryByText('No active evidence is linked to this project.')).not.toBeInTheDocument()
  expect(await screen.findByText('No post-processing recommendations for this project yet.')).toBeInTheDocument()
  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('No active evidence is linked to this project.')).toBeInTheDocument()
  expect(sourcesApi.postProcessingDecisions).toHaveBeenCalledExactlyOnceWith({ project_id: 'project', exclude_not_relevant: true, limit: 5 })
})
