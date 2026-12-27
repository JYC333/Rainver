import { Suspense } from 'react'
import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { lazyPage, pageEvaluated } from './lazyPage'

it('renders a page that already ran without showing its fallback, and loads any other', async () => {
  const load = vi.fn(async () => ({ default: () => <p>Loaded</p> }))
  const Ready = lazyPage('tasks/TasksModule.tsx', load)
  const Other = lazyPage('home/HomePage.tsx', load)
  pageEvaluated('tasks/TasksModule.tsx', { default: () => <p>Ready</p> })
  render(<><Suspense fallback="Waiting"><Ready /></Suspense><Suspense fallback="Loading"><Other /></Suspense></>)
  expect(screen.getByText('Ready')).toBeInTheDocument()
  expect(screen.queryByText('Waiting')).not.toBeInTheDocument()
  expect(await screen.findByText('Loaded')).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(1)
})
