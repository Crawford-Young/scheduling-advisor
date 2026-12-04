import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

/** Placeholder message bubbles in the chat column. */
const MESSAGE_SKELETON_COUNT = 3

/**
 * Full-height like the page (chat is exempt from the `max-w-5xl` container rule):
 * header bar, the chat column with its composer, and the schedule panel from `md` up.
 */
export default function ChatConversationLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="flex h-full flex-col gap-4" aria-busy="true">
        <Skeleton className="h-12 w-full rounded-lg" />
        <div className="flex flex-1 gap-4">
          <div className="flex flex-1 flex-col gap-3">
            {Array.from({ length: MESSAGE_SKELETON_COUNT }, (_, i) => (
              <Skeleton
                key={i}
                className={i % 2 === 0 ? 'h-16 w-3/4 rounded-xl' : 'ml-auto h-12 w-1/2 rounded-xl'}
              />
            ))}
            <Skeleton className="mt-auto h-20 w-full rounded-xl" />
          </div>
          <Skeleton className="hidden w-80 rounded-xl md:block" />
        </div>
      </div>
    </ViewTransition>
  )
}
