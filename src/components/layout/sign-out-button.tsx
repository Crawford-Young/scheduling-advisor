'use client'

import * as React from 'react'
import { clearKeptChat } from '@/lib/chat/kept-chat'

interface SignOutButtonProps {
  readonly className: string
  /** The name for an icon-only button; without it the text names the button. */
  readonly 'aria-label'?: string
  readonly children: React.ReactNode
}

/**
 * The submit button of a sign-out form. The form's server action signs out, so
 * it works before hydration too; the click only clears this tab's kept chat data.
 */
export function SignOutButton({
  className,
  'aria-label': ariaLabel,
  children,
}: SignOutButtonProps): React.JSX.Element {
  return (
    <button type="submit" onClick={clearKeptChat} aria-label={ariaLabel} className={className}>
      {children}
    </button>
  )
}
