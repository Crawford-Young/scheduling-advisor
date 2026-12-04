import * as React from 'react'
import { Lock } from 'lucide-react'
import { cn } from '@/lib/utils'

interface FixedMarkProps {
  readonly className?: string
}

/**
 * The one way a fixed event or series (cybond-specs#9) is marked outside the
 * calendar grid: the same Lucide lock the library's chip uses, named "Fixed"
 * for assistive tech and given a "Fixed" tooltip for pointer users.
 */
export function FixedMark({ className }: FixedMarkProps): React.JSX.Element {
  return (
    <span
      role="img"
      aria-label="Fixed"
      title="Fixed"
      className={cn('text-muted-foreground inline-flex shrink-0 items-center', className)}
    >
      <Lock className="size-4" aria-hidden="true" />
    </span>
  )
}
