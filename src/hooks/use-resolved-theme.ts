import { useSyncExternalStore } from 'react'
import { useMediaQuery } from '@/hooks/use-media-query'
import { DEFAULT_THEME, THEME_STORAGE_KEY, type ResolvedTheme } from '@/lib/theme'

function readStoredTheme(): string {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) ?? DEFAULT_THEME
  } catch {
    // Storage can be blocked; next-themes answers its default then too.
    return DEFAULT_THEME
  }
}

// Read once per render: nothing changes the stored choice while this is mounted.
const subscribeToNothing = (): (() => void) => () => {}
const serverTheme = (): string => DEFAULT_THEME

/**
 * The theme next-themes would show, for a page outside its `ThemeProvider`
 * (`global-error.tsx`). Inside the provider use next-themes' `useTheme`.
 */
export function useResolvedTheme(): ResolvedTheme {
  const stored = useSyncExternalStore(subscribeToNothing, readStoredTheme, serverTheme)
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)')
  if (stored === 'system') return systemDark ? 'dark' : 'light'
  return stored === 'light' || stored === 'dark' ? stored : DEFAULT_THEME
}
