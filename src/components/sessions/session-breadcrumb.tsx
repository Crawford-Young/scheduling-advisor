'use client'

import * as React from 'react'
import Link from 'next/link'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/lib/ui'
import { useIsClient } from '@/hooks/use-is-client'
import { sessionDayParam, type SessionTime } from './session-start'

interface SessionBreadcrumbProps extends Omit<SessionTime, 'startAt'> {
  /** ISO instant, or null for an unscheduled event. */
  readonly startAt: string | null
  readonly title: string
}

/**
 * "Calendar › <title>". The calendar link opens on the session's LOCAL day,
 * which only the browser knows — the server render links to the plain
 * calendar and the browser adds `?date=` after hydration.
 */
export function SessionBreadcrumb({
  startAt,
  title,
  ...time
}: SessionBreadcrumbProps): React.JSX.Element {
  const isClient = useIsClient()
  const href =
    isClient && startAt !== null
      ? `/calendar?date=${sessionDayParam({ ...time, startAt })}`
      : '/calendar'
  return (
    <Breadcrumb aria-label="Breadcrumb">
      <BreadcrumbList>
        <BreadcrumbItem>
          <Link
            href={href}
            className="hover:text-foreground inline-flex min-h-11 min-w-11 items-center transition-colors duration-150"
          >
            Calendar
          </Link>
        </BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem className="min-w-0">
          <BreadcrumbPage className="truncate">{title}</BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  )
}
