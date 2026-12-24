import * as React from 'react'
import Link from 'next/link'
import { Repeat } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { SeriesPatternLink } from '@/lib/series-pattern-words'

export interface SeriesPopoverRowProps {
  /** The series' words and link (`buildSeriesLinks`, built by the calendar page). */
  readonly link: Pick<SeriesPatternLink, 'pattern' | 'href'>
  /** The caller's spacing: the popover's detail rhythm, or the edit dialog's. */
  readonly className?: string
}

/**
 * "Repeats · Every weekday" with a "View series" link (cybond-specs#46), on an
 * occurrence of a series: the chip popover and the calendar's edit dialog. The
 * words are app-written from the rule, never the event's own text.
 */
export function SeriesPopoverRow({ link, className }: SeriesPopoverRowProps): React.JSX.Element {
  return (
    <div
      data-testid="series-pattern"
      className={cn('text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs', className)}
    >
      <Repeat className="size-3.5 shrink-0" aria-hidden="true" />
      <p>{`Repeats · ${link.pattern}`}</p>
      <Link href={link.href} className="text-foreground font-medium underline underline-offset-4">
        View series
      </Link>
    </div>
  )
}
