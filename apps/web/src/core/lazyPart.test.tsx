import { Suspense } from 'react'
import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { lazyPart } from './lazyPart'

const Loaded = ({ name }: { name: string }) => <p>{name} loaded</p>

it('renders a part whose code was fetched ahead without its fallback, and fetches it once', async () => {
  const load = vi.fn(async () => Loaded)
  const Part = lazyPart(load)
  await Promise.all([Part.preload(), Part.preload()])
  render(<Suspense fallback="Waiting"><Part name="Ahead" /></Suspense>)
  expect(screen.getByText('Ahead loaded')).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(1)
})

it('loads a part when it is shown, also after fetching it ahead has failed', async () => {
  const load = vi.fn(async () => Loaded).mockRejectedValueOnce(new Error('offline'))
  const Part = lazyPart(load)
  await expect(Part.preload()).rejects.toThrow('offline')
  render(<Suspense fallback="Waiting"><Part name="Later" /></Suspense>)
  expect(screen.getByText('Waiting')).toBeInTheDocument()
  expect(await screen.findByText('Later loaded')).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(2)
})
