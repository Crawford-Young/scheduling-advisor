import * as React from 'react'
import { Label } from '@/lib/ui'
import { cn } from '@/lib/utils'

/** Native selects in the Input's shape, at a 44px target: reliable on phones and in tests. */
export const SELECT_CLASS =
  'border-input bg-background ring-offset-background focus-visible:ring-ring flex h-11 w-full rounded border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none'

export interface FieldAria {
  readonly id: string
  readonly 'aria-invalid'?: true
  readonly 'aria-describedby'?: string
}

interface FormFieldProps {
  readonly id: string
  readonly label: string
  readonly error?: string
  readonly className?: string
  /** Renders the control with the id and error wiring it must carry. */
  readonly children: (aria: FieldAria) => React.ReactNode
}

/** A label, its control (an input as tall as a select) and its error line, tied for assistive tech. */
export function FormField({
  id,
  label,
  error,
  className,
  children,
}: FormFieldProps): React.JSX.Element {
  const errorId = `${id}-error`
  const aria: FieldAria =
    error === undefined ? { id } : { id, 'aria-invalid': true, 'aria-describedby': errorId }
  return (
    <div className={cn('space-y-2 [&>input]:h-11', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children(aria)}
      {error !== undefined && (
        <p id={errorId} className="text-destructive-text text-sm">
          {error}
        </p>
      )}
    </div>
  )
}
