import * as React from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

interface EmptyPanelProps {
  readonly icon: LucideIcon
  /** Short headline: what the space would hold. */
  readonly title: string
  /** One line on what to do next. */
  readonly description?: React.ReactNode
  /** At most one action (a button or link). */
  readonly action?: React.ReactNode
  /** Renders the headline as a heading of this level instead of a paragraph. */
  readonly headingLevel?: 2 | 3
  readonly className?: string
  readonly testId?: string
}

/**
 * An empty or zero state, built to the design system's anatomy (icon 24px,
 * headline, one line, one action), centred in the space it replaces. Spacing:
 * `gap-2` keeps icon, headline and line one group; the action sits a further
 * `mt-2` (16px total) below, so it reads as the next step, not part of the text.
 */
export function EmptyPanel({
  icon: Icon,
  title,
  description,
  action,
  headingLevel,
  className,
  testId,
}: EmptyPanelProps): React.JSX.Element {
  const Heading = headingLevel === undefined ? 'p' : (`h${headingLevel}` as const)
  return (
    <div
      data-testid={testId}
      className={cn(
        'flex flex-col items-center justify-center gap-2 px-6 py-12 text-center',
        className,
      )}
    >
      <Icon className="text-muted-foreground size-6" aria-hidden="true" />
      <Heading className="text-foreground text-sm font-medium">{title}</Heading>
      {description !== undefined && (
        <p className="text-muted-foreground max-w-sm text-sm">{description}</p>
      )}
      {action !== undefined && (
        <div className="mt-2 flex flex-wrap items-center justify-center gap-4">{action}</div>
      )}
    </div>
  )
}
