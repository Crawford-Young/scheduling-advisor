'use client'
import { useTheme } from 'next-themes'

import { ThemeToggle } from '@/lib/ui'

interface AppThemeToggleProps {
  readonly className?: string
}

/** The library's theme switch, wired to the app's next-themes provider. */
export function AppThemeToggle({ className }: AppThemeToggleProps): React.JSX.Element {
  const { resolvedTheme, setTheme } = useTheme()
  return <ThemeToggle theme={resolvedTheme} onThemeChange={setTheme} className={className} />
}
