'use client'

import * as React from 'react'
import Link from 'next/link'
import { useIsClient } from '@/hooks/use-is-client'
import { sessionDayParam, type SessionTime } from './session-start'

interface MoveSessionLinkProps extends SessionTime {
  readonly eventId: string
}

/**
 * "Move": the calendar on the session's LOCAL day with this session's edit form
 * open (cybond-specs#2). Only the browser knows that day, so the server render
 * names none, like the breadcrumb. The negative margin keeps the 44px target
 * from making the line it sits on taller.
 */
export function MoveSessionLink({ eventId, ...time }: MoveSessionLinkProps): React.JSX.Element {
  const isClient = useIsClient()
  const params = new URLSearchParams()
  if (isClient) params.set('date', sessionDayParam(time))
  params.set('event', eventId)
  return (
    <Link
      href={`/calendar?${params.toString()}`}
      className="text-foreground focus-visible:ring-ring -my-3 inline-flex min-h-11 min-w-11 shrink-0 items-center rounded-sm text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
    >
      Move<span className="sr-only"> this session</span>
    </Link>
  )
}
