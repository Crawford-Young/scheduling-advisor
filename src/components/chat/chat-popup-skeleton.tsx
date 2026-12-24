import * as React from 'react'
import { Skeleton } from '@/lib/ui'
import { cn } from '@/lib/utils'

const LOADING_LABEL = 'Loading chat'
// The library's base fill is the panel's own, so each shape is raised off it.
const SHAPE_CLASS = 'bg-surface-raised'
/** Cy's bubbles on the left, the person's on the right, as the messages sit. */
const BUBBLE_CLASSES = [
  'ml-auto h-9 w-1/2 rounded-br-md',
  'h-16 w-3/4 rounded-bl-md',
  'ml-auto h-9 w-2/5 rounded-br-md',
  'h-24 w-4/5 rounded-bl-md',
] as const

/** The chat popup's shape while its conversation loads: bubble rows over a composer bar. */
export function ChatPopupSkeleton(): React.JSX.Element {
  return (
    <div role="status" className="h-full">
      <span className="sr-only">{LOADING_LABEL}</span>
      <div aria-hidden="true" className="flex h-full flex-col">
        <div className="min-h-0 flex-1 space-y-4 overflow-hidden p-4">
          {BUBBLE_CLASSES.map((shape) => (
            <Skeleton
              key={shape}
              data-testid="skeleton-bubble"
              className={cn(SHAPE_CLASS, 'rounded-2xl', shape)}
            />
          ))}
        </div>
        <div className="border-border flex gap-2 border-t p-3">
          <Skeleton data-testid="skeleton-composer" className={cn(SHAPE_CLASS, 'h-11 flex-1')} />
          <Skeleton className={cn(SHAPE_CLASS, 'size-11 shrink-0')} />
        </div>
      </div>
    </div>
  )
}
