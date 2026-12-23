'use client'

import { useTheme } from 'next-themes'

import { ThemeToggle } from '@/lib/ui'
import { cn } from '@/lib/utils'

interface AppThemeToggleProps {
  readonly className?: string
}

/** The library's `ThemeToggle` on the app's own theme; 44px, so a full phone tap target. */
export function AppThemeToggle({ className }: AppThemeToggleProps): React.JSX.Element {
  const { resolvedTheme, setTheme } = useTheme()
  return (
    <ThemeToggle
      theme={resolvedTheme}
      onThemeChange={setTheme}
      className={cn('size-11', className)}
    />
  )
}
