import { Suspense, type ReactNode } from 'react'
import { Skeleton } from '../components/ui/skeleton'
import ErrorBoundary from './ErrorBoundary'

export function PageLoader() {
  return (
    <div className="space-y-3 p-6">
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-48 w-full" />
    </div>
  )
}

/** A lazily loaded page: a failed import shows the update-aware panel. */
export function SuspensePage({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<PageLoader />}>
        {children}
      </Suspense>
    </ErrorBoundary>
  )
}

/**
 * Part of a page whose code loads when it is first shown. The rest of the page
 * stays usable meanwhile, and a failed import replaces only this part.
 * `onFailed` tells the rest that this part will not report anything itself.
 */
export function LazyPart({ fallback = null, onFailed, children }: { fallback?: ReactNode; onFailed?: () => void; children: ReactNode }) {
  return <ErrorBoundary onFailed={onFailed}><Suspense fallback={fallback}>{children}</Suspense></ErrorBoundary>
}
