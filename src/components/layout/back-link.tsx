import * as React from 'react'
import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import { Button } from '@/lib/ui'
import type { BackTarget } from '@/lib/back-link'

/**
 * A page's way back (#804), as the goal pages have it: an arrow and the
 * parent's name. Server-safe: it styles the link through `Button asChild`,
 * never `buttonVariants()`. 44px tall on phones, as ChatHeader's back button.
 */
export function BackLink({ href, label }: BackTarget): React.JSX.Element {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-3 max-md:h-11">
      <Link href={href}>
        <ArrowLeft aria-hidden="true" />
        {label}
      </Link>
    </Button>
  )
}
