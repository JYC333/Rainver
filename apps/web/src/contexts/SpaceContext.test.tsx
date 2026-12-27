import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { ApiRequestError, authApi } from '../api/client'
import { SpaceProvider, useSpace } from './SpaceContext'

vi.mock('./AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'user-1', default_space_id: 'personal-1' } }),
}))

vi.mock('../api/client', async () => ({
  ApiRequestError: (await import('../api/transport')).ApiRequestError,
  authApi: { mySpaces: vi.fn(async () => [{ id: 'personal-1', type: 'personal', role: 'owner' }]) },
  setSpaceContext: vi.fn(),
}))

function Location() {
  return <output>{useLocation().pathname}</output>
}

it('stays at the address of an unavailable Space instead of opening another one', async () => {
  render(
    <MemoryRouter initialEntries={['/spaces/removed/tasks']} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <SpaceProvider><Location /></SpaceProvider>
    </MemoryRouter>,
  )

  expect(await screen.findByText('/spaces/removed/tasks')).toBeVisible()
})

it('withholds old membership on failure and distinguishes retry, empty membership and refusal', async () => {
  const { result } = renderHook(useSpace, { wrapper: ({ children }) =>
    <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}><SpaceProvider>{children}</SpaceProvider></MemoryRouter> })
  await waitFor(() => expect(result.current.personalSpaceId).toBe('personal-1'))
  vi.mocked(authApi.mySpaces).mockRejectedValueOnce(new ApiRequestError('temporary', 503))
    .mockResolvedValueOnce([]).mockRejectedValueOnce(new ApiRequestError('forbidden', 403))
  await act(() => result.current.reloadSpaces())
  expect(result.current).toMatchObject({ spaces: [], spacesLoading: false, spacesError: 'failed', personalSpaceId: null })
  await act(() => result.current.reloadSpaces())
  expect(result.current).toMatchObject({ spaces: [], spacesError: null })
  await act(() => result.current.reloadSpaces())
  expect(result.current).toMatchObject({ spaces: [], spacesError: 'denied' })
})
