'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { MessageSquarePlus } from 'lucide-react'
import { Button } from '@/lib/ui'
import { reportError } from '@/lib/report-error'
import { openNewConversation } from '@/server/actions/conversations'
import { noticeActionError } from '@/lib/action-error-notice'

const OPEN_FAILED = "Couldn't open a new chat. Try again."

interface NewConversationButtonProps {
  /** Called once the chat has opened (after the push), so a sheet can close. */
  readonly onOpened?: () => void
}

/**
 * Opens the caller's unused chat, or a new one, at its own `/chat/<id>`: the
 * address is real from the first paint, so a reload or Back keeps the chat. A
 * failed open says so beside the button and leaves the page as it was (#266).
 */
export function NewConversationButton({
  onOpened,
}: NewConversationButtonProps = {}): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = React.useTransition()
  const [failed, setFailed] = React.useState(false)
  // Two presses in one tick both run before React re-renders the pending flag,
  // so a ref holds the button from the first press on.
  const opening = React.useRef(false)

  // aria-disabled, not native disabled: a held button keeps the focus it had.
  function handleClick(): void {
    if (opening.current || isPending) return
    opening.current = true
    setFailed(false)
    startTransition(async () => {
      try {
        const { id } = await openNewConversation()
        router.push(`/chat/${id}`)
        onOpened?.()
      } catch (error) {
        reportError(error)
        noticeActionError(error)
        setFailed(true)
      } finally {
        // isPending holds the button from here until the transition ends.
        opening.current = false
      }
    })
  }

  return (
    <>
      <Button
        type="button"
        onClick={handleClick}
        aria-disabled={isPending}
        className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-[20rem]:h-auto max-[20rem]:whitespace-normal"
      >
        <MessageSquarePlus className="mr-1 h-4 w-4" aria-hidden />
        New conversation
      </Button>
      {failed && (
        <p role="alert" className="text-destructive-text text-sm">
          {OPEN_FAILED}
        </p>
      )}
    </>
  )
}
