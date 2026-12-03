'use client'
import * as React from 'react'

interface SplashContextValue {
  readonly splashActive: boolean
  /**
   * True once this page's splash is over: it played and ended, or it will not
   * play this session (`skipSplash`). Surfaces that must not open under the
   * splash (the one-time sharing setup step) wait for it; `!splashActive`
   * alone is also true in the gap before the splash decides to play.
   */
  readonly splashSettled: boolean
  readonly showSplash: () => void
  readonly endSplash: () => void
  readonly skipSplash: () => void
}

const SplashContext = React.createContext<SplashContextValue | null>(null)

export function SplashProvider({
  children,
}: {
  readonly children: React.ReactNode
}): React.JSX.Element {
  const [splashActive, setSplashActive] = React.useState(false)
  const [splashSettled, setSplashSettled] = React.useState(false)
  const showSplash = React.useCallback(() => setSplashActive(true), [])
  const endSplash = React.useCallback(() => {
    setSplashActive(false)
    setSplashSettled(true)
  }, [])
  const skipSplash = React.useCallback(() => setSplashSettled(true), [])
  const value = React.useMemo(
    () => ({ splashActive, splashSettled, showSplash, endSplash, skipSplash }),
    [splashActive, splashSettled, showSplash, endSplash, skipSplash],
  )
  return <SplashContext.Provider value={value}>{children}</SplashContext.Provider>
}

export function useSplash(): SplashContextValue {
  const ctx = React.useContext(SplashContext)
  if (ctx === null) throw new Error('useSplash must be used within SplashProvider')
  return ctx
}
