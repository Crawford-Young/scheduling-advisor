import * as React from 'react'
import { cn } from '@/lib/utils'

// App-side shim until the library ships a settings row primitive
// (Crawford-Young/component-library#247); delete it when that lands.

interface RowProps {
  readonly label: React.ReactNode
  /** Names the control the label belongs to; without it the label is plain text. */
  readonly htmlFor?: string
  readonly description?: React.ReactNode
  /** Lets a control point `aria-describedby` at the description line. */
  readonly descriptionId?: string
  readonly leading?: React.ReactNode
  readonly trailing?: React.ReactNode
  /** Renders full width under the label line (e.g. a field or a pill group). */
  readonly children?: React.ReactNode
  /** Opt-in: below md, `trailing` takes its own full-width line under the label. */
  readonly stackTrailing?: boolean
  readonly className?: string
}

/**
 * One line of a settings list: at least 48px tall, label and help on the left,
 * a control on the right. A parent `divide-border divide-y` draws hairlines.
 */
export function Row({
  label,
  htmlFor,
  description,
  descriptionId,
  leading,
  trailing,
  children,
  stackTrailing = false,
  className,
}: RowProps): React.JSX.Element {
  const labelClass = 'text-foreground text-sm font-medium'
  return (
    <div className={cn('flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 py-2', className)}>
      {leading}
      <div className="min-w-0 flex-1 space-y-0.5 max-[20rem]:min-w-[min(7rem,100%)]">
        {htmlFor ? (
          <label htmlFor={htmlFor} className={labelClass}>
            {label}
          </label>
        ) : (
          <span className={labelClass}>{label}</span>
        )}
        {description ? (
          <p id={descriptionId} className="text-muted-foreground text-xs">
            {description}
          </p>
        ) : null}
      </div>
      {stackTrailing && trailing ? <div className="max-md:w-full">{trailing}</div> : trailing}
      {children ? <div className="w-full">{children}</div> : null}
    </div>
  )
}
