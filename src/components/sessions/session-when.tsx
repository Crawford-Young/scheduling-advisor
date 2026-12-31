'use client'

import * as React from 'react'
import { useIsClient } from '@/hooks/use-is-client'
import { formatSessionWhen } from '@/lib/session-plan-format'
import { sessionStart } from './session-start'

interface SessionWhenProps {
  /** ISO instant, or null for an unscheduled event. */
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly use24h: boolean
}

/**
 * The session's day and time in the viewer's LOCAL wall clock. The server
 * cannot know the viewer's zone, so the text is formatted only in the
 * browser; the server render keeps an empty line of the same height.
 */
export function SessionWhen({
  startAt,
  endAt,
  allDay,
  use24h,
}: SessionWhenProps): React.JSX.Element | null {
  const isClient = useIsClient()
  if (startAt === null) return null
  let text = ''
  if (isClient) {
    const end = endAt === null ? null : new Date(endAt)
    text = formatSessionWhen(sessionStart({ startAt, endAt, allDay }), end, allDay, use24h)
  }
  return <p className="text-muted-foreground min-h-5 text-sm font-medium">{text}</p>
}
