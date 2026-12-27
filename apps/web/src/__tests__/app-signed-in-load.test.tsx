import { act, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

// React holds the next reveal for up to 300 ms after any Suspense fallback, so a
// page load that finds someone signed in must not show one for the app itself.
const state = vi.hoisted(() => ({
  auth: { currentUser: null as { id: string } | null, isLoading: true, sessionUnavailable: false },
  pageArrived: undefined as undefined | (() => void),
}))
vi.mock('../contexts/AuthContext', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ ...state.auth, reloadUser: async () => {}, logout: async () => {} }),
}))
vi.mock('../contexts/SpaceContext', () => ({ SpaceProvider: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('../AuthenticatedApp', () => ({
  default: () => <p>Signed-in app</p>,
  firstScreen: new Promise<void>(resolve => { state.pageArrived = resolve }),
}))

import App from '../App'

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })))
  window.history.replaceState(null, '', '/home')
})

it('keeps the loader it already shows until the app is there, without a fallback in its place', async () => {
  const view = render(<App />)
  const loader = view.container.querySelector('[data-slot=skeleton], .animate-pulse')
  expect(loader).not.toBeNull()
  state.auth = { currentUser: { id: 'u' }, isLoading: false, sessionUnavailable: false }
  view.rerender(<App />)
  // A Suspense fallback would hide it and show another.
  expect(loader).toBeVisible()

  await vi.waitFor(() => expect(state.pageArrived).toBeDefined())
  await act(async () => { state.pageArrived!() })
  expect(await screen.findByText('Signed-in app')).toBeInTheDocument()
})
