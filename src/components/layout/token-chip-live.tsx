'use client'

import * as React from 'react'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { TokenChip } from '@/lib/ui'
import { noticeActionError } from '@/lib/action-error-notice'
import { getTokenBalanceAction } from '@/server/actions/tokens'

interface TokenChipLiveProps {
  readonly initialBalance: number
}

export function TokenChipLive({ initialBalance }: TokenChipLiveProps): React.JSX.Element {
  const [balance, setBalance] = useState(initialBalance)

  useEffect(() => {
    async function refresh(): Promise<void> {
      try {
        setBalance(await getTokenBalanceAction())
      } catch (error) {
        // Non-fatal, a stale balance is fine; an ended session is said once.
        noticeActionError(error)
      }
    }
    function handleChanged(): void {
      void refresh()
    }
    window.addEventListener('token-balance-changed', handleChanged)
    return () => window.removeEventListener('token-balance-changed', handleChanged)
  }, [])

  // The chip shows only the number, so the name carries it too: a label that
  // leaves out the visible text fails WCAG 2.5.3 (label in name, #104).
  return (
    <Link
      href="/tokens"
      aria-label={`Manage tokens, ${balance} left`}
      className="transition-opacity hover:opacity-80"
    >
      <TokenChip balance={balance} />
    </Link>
  )
}
