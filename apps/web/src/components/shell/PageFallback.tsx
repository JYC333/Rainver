import { Skeleton } from '../ui/skeleton'

/** What a module shows while one of its lazily loaded pages is on its way. */
export function PageFallback() {
  return (
    <div className="p-6 space-y-4">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-64 w-full" />
    </div>
  )
}
