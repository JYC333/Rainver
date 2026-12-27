import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const api = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn() }))
vi.mock('../../../api/client', () => ({ proposalsApi: api }))
vi.mock('../../../core/spaceNav', async () => ({ SpaceLink: (await import('react-router-dom')).Link }))
import i18n from '../../../i18n'
import { ApiRequestError } from '../../../api/transport'
import { ActionPreviewCards } from '../ActionPreviewCard'
import { ConversationScope } from '../ConversationScope'
import type { ChatActionPreview } from '../../../types/api'

/** The card on which a person shares one of their files with a Project: only its owner sees and decides it, and deciding starts no Agent turn. */
const preview: ChatActionPreview = {
  action_id: 'file.share.propose', proposal_id: 's-1', proposal_type: 'file_share', status: 'proposed',
  title: 'Share a file with Robotics', summary: 'Accepting adds one of your files', decidable_by_user_id: 'owner', risk_level: 'medium', scope: null,
}
const file_share = { project_name: 'Robotics', title: 'Interview notes', file_name: 'notes-v3.pdf' }
const live = (status = 'pending', patch = {}) => ({ id: 's-1', status, expired: false, file_share, ...patch })
const show = (onDecision?: () => Promise<void>, viewer = 'owner') => render(<MemoryRouter><ConversationScope spaceId="space-1">
  <ActionPreviewCards previews={[preview]} viewerUserId={viewer} onDecision={onDecision} />
</ConversationScope></MemoryRouter>)

beforeEach(() => { vi.resetAllMocks(); api.get.mockResolvedValue(live()) })
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en') }) })

describe('the file share card', () => {
  it('names the file, the Project and who will see it, and shares without starting another turn', async () => {
    const onDecision = vi.fn(async () => {})
    api.accept.mockResolvedValue({ result_type: 'file_share', result: { applied: true }, proposal: { id: 's-1', status: 'accepted' } })
    show(onDecision)
    const details = await screen.findByTestId('file-share-card')
    expect(screen.getByText('Share a file with Robotics')).toBeInTheDocument()
    for (const text of ['Interview notes', 'notes-v3.pdf', 'Robotics', /Everyone who can read the Project/, /Nothing is shared until you accept/]) {
      expect(within(details).getByText(text)).toBeInTheDocument()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/Shared\. The file is in the Project/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing is shared until you accept/)).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(onDecision).not.toHaveBeenCalled()
  })

  it('can be decided where the conversation takes no decisions itself, and is shown to nobody else', async () => {
    api.reject.mockResolvedValue({})
    const view = show()
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    expect(await screen.findByText('Rejected')).toBeInTheDocument()
    view.unmount()
    show(undefined, 'somebody-else')
    expect(screen.queryByText(/Share a file/)).toBeNull()
  })

  it('says that nothing was shared when a newer version had arrived, now and when it is opened again', async () => {
    api.accept.mockResolvedValue({ result_type: 'file_share', result: { applied: false, reason: 'newer_version' }, proposal: { id: 's-1', status: 'superseded' } })
    const view = show()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/Not shared: the file has a newer version/)).toBeInTheDocument()
    expect(screen.getByText('Not shared · newer version')).toBeInTheDocument()
    expect(screen.queryByText(/^Shared\./)).toBeNull()
    view.unmount()
    api.get.mockResolvedValue(live('superseded'))
    show()
    expect(await screen.findByText(/Not shared: the file has a newer version/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
  })

  it('says in the person\'s language why nothing was shared, and stays open', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    api.accept.mockRejectedValueOnce(new ApiRequestError('You can no longer share this', 409, 'file_share_right_lost'))
      .mockRejectedValueOnce(new ApiRequestError('The file does not fit', 409, 'storage_quota_exceeded'))
    show()
    expect(await screen.findByText('与 Robotics 共享文件')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: '接受' }))
    expect(await screen.findByText(/你已无权把这个文件共享到该项目/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '接受' }))
    expect(await screen.findByText(i18n.t('add_material.reasons.storage_quota_exceeded'))).toBeInTheDocument()
    expect(screen.queryByText('已共享。文件已在项目的阅读材料中。')).toBeNull()
  })
})
