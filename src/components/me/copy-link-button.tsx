'use client'

import * as React from 'react'
import { Link2 } from 'lucide-react'
import { Button, toast } from '@/lib/ui'

interface CopyLinkButtonProps {
  /** The full profile URL, on the canonical origin. */
  readonly url: string
}

/**
 * Copies the member's profile link (cybond-specs#17). The clipboard needs a
 * secure context and can be refused, so a failure shows the link itself in
 * the toast instead of failing silently.
 */
export function CopyLinkButton({ url }: CopyLinkButtonProps): React.JSX.Element {
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(url)
      toast.success('Profile link copied.')
    } catch {
      toast.error(`Could not copy. Your link: ${url}`)
    }
  }

  return (
    <Button type="button" variant="ghost" size="sm" className="h-11 px-2" onClick={copy}>
      <Link2 aria-hidden="true" />
      Copy link
    </Button>
  )
}
