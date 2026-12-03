import { useEffect, useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'

const MESSAGE = 'Loading...'

/**
 * How long the status region sits empty before the message goes into it.
 *
 * Several screen readers announce a live region only when its content
 * changes, not when the region appears already holding text, so the region
 * mounts empty and is filled a moment later. A load that finishes sooner
 * announces nothing, which spares a quick page change from being talked over.
 */
export const ANNOUNCE_DELAY_MS = 100

export function PageLoader() {
  const [announce, setAnnounce] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setAnnounce(true), ANNOUNCE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [])

  return (
    <div className="min-h-screen bg-background p-4 md:p-6">
      <div className="mx-auto max-w-7xl space-y-6" aria-hidden="true" data-testid="page-skeleton">
        {/* Top bar skeleton */}
        <div className="flex items-center justify-between border-b border-border/50 pb-4">
          <div className="flex items-center gap-3">
            <Skeleton className="h-8 w-8 rounded-md" />
            <Skeleton className="h-5 w-36" />
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-8 w-24 rounded-md" />
            <Skeleton className="h-8 w-8 rounded-full" />
          </div>
        </div>

        {/* Summary metric cards */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
        </div>

        {/* Main content panel */}
        <div className="space-y-3 rounded-xl border border-border/50 p-4">
          <div className="flex items-center justify-between">
            <Skeleton className="h-5 w-44" />
            <Skeleton className="h-8 w-28 rounded-md" />
          </div>
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-3/4 rounded-md" />
        </div>
      </div>

      {/* output is a polite status region by default, so no role is needed. */}
      <output className="sr-only">{announce ? MESSAGE : ''}</output>
    </div>
  )
}
