import * as React from 'react'
import Link from 'next/link'
import { Eye } from 'lucide-react'
import { LinkPendingReporter } from '@/components/layout/nav-progress'

/**
 * Tops `/u/<own username>?as=friend` (cybond-specs#17): says the owner is
 * looking at their own profile through a friend's eyes, and leads back to
 * the Me tab where the controls live. Full width; the link is 44px tall.
 */
export function FriendPreviewBanner(): React.JSX.Element {
  return (
    <section
      aria-label="Friend preview"
      className="border-border bg-muted flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-1"
    >
      <Eye className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden="true" />
      <p className="text-foreground min-w-0 flex-1 py-2 text-sm">
        This is your profile as a friend sees it.{' '}
        <span className="text-muted-foreground">
          Private events never show; details show only where you shared them.
        </span>
      </p>
      <Link
        href="/me"
        className="text-foreground focus-visible:ring-ring inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
      >
        Done
        <LinkPendingReporter />
      </Link>
    </section>
  )
}
