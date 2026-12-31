'use client'

import { MessageSquare } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useRef, useState, useTransition } from 'react'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'
import { NO_TOKENS_ERROR } from '@/lib/day-check-in'
import { Button } from '@/lib/ui'
import { startSessionWalk } from '@/server/actions/session-walk'

const START_FAILED = 'Could not start the chat. Try again.'
const NO_TOKENS_MESSAGE = "You're out of tokens. You can still check in on this page."

interface WalkThroughStartProps {
  readonly eventId: string
}

/**
 * "Walk me through it" (cybond-specs#5): opens a chat with Cy tied to this
 * session, with a first line in the composer. Nothing is sent, or charged,
 * until the person sends it. The page shows this only while the session can
 * still be checked in; the action checks again.
 */
export function WalkThroughStart({ eventId }: WalkThroughStartProps): React.JSX.Element {
  const router = useRouter()
  const busy = useRef(false)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function start(): void {
    // A pending button stays focusable, so a second press is refused here.
    if (busy.current) return
    busy.current = true
    setError(null)
    startTransition(async () => {
      const result = await startSessionWalk(eventId).catch(noticeElse(null))
      busy.current = false
      if (result === NOTICED) return
      if (result === null) return setError(START_FAILED)
      if ('error' in result) {
        return setError(result.error === NO_TOKENS_ERROR ? NO_TOKENS_MESSAGE : result.error)
      }
      router.push(`/chat/${result.data.id}?seed=session`)
    })
  }

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="secondary"
        aria-disabled={pending || undefined}
        onClick={start}
        className="h-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-[20rem]:h-auto max-[20rem]:min-h-11 max-[20rem]:whitespace-normal"
      >
        <MessageSquare className="h-4 w-4" aria-hidden="true" />
        Walk me through it
      </Button>
      <p className="text-muted-foreground text-sm">
        Cy goes through the plan with you in a chat, then you confirm the check-in.
      </p>
      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
    </div>
  )
}
