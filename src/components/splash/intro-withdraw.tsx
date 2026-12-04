'use client'
import { useEffect } from 'react'
import { withdrawIntro } from '@/lib/intro-preference'

/**
 * Rendered by the 404: stands down an intro splash that would otherwise play
 * over it, or use itself up on it (#128). See `withdrawIntro`.
 */
export function IntroWithdraw(): null {
  useEffect(() => {
    withdrawIntro()
  }, [])
  return null
}
