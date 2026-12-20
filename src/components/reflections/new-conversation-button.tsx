'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { MessageSquarePlus } from 'lucide-react'
import { Button } from '@/lib/ui'
import { openNewConversation } from '@/server/actions/conversations'

/**
 * Opens the caller's unused chat, or a new one, at its own `/chat/<id>`: the
 * address is real from the first paint, so a reload or Back keeps the chat.
 */
export function NewConversationButton(): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = React.useTransition()
  // Two presses in one tick both run before React re-renders the pending flag,
  // so a ref holds the button from the first press on.
  const opening = React.useRef(false)

  // aria-disabled, not native disabled: a held button keeps the focus it had.
  function handleClick(): void {
    if (opening.current || isPending) return
    opening.current = true
    startTransition(async () => {
      try {
        const { id } = await openNewConversation()
        router.push(`/chat/${id}`)
      } finally {
        // isPending holds the button from here until the transition ends.
        opening.current = false
      }
    })
  }

  return (
    <Button
      type="button"
      onClick={handleClick}
      aria-disabled={isPending}
      className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      <MessageSquarePlus className="mr-1 h-4 w-4" aria-hidden />
      New conversation
    </Button>
  )
}
