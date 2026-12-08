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

  // The pending flag is set within the press itself, so the disabled button
  // takes no second press while the action is out.
  function handleClick(): void {
    startTransition(async () => {
      const { id } = await openNewConversation()
      router.push(`/chat/${id}`)
    })
  }

  return (
    <Button type="button" onClick={handleClick} disabled={isPending}>
      <MessageSquarePlus className="mr-1 h-4 w-4" aria-hidden />
      New conversation
    </Button>
  )
}
