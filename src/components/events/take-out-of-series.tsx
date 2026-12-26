'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Button, toast } from '@/lib/ui'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'
import { actionErrorText } from '@/lib/goals/builder'
import { takeOutOfSeries } from '@/server/actions/series-added'
import { focusFell } from './focus-fell'

const TAKE_OUT_FAILED = 'Could not take this event out.'

export interface TakeOutOfSeriesButtonProps {
  readonly eventId: string
  readonly title: string
  readonly seriesTitle: string
}

/**
 * Takes an added event out of its series (cybond-specs#46): it is listed as a
 * one-off again. Its line then leaves the opened series with this button, so
 * focus goes to the button that opened the series.
 */
export function TakeOutOfSeriesButton({
  eventId,
  title,
  seriesTitle,
}: TakeOutOfSeriesButtonProps): React.JSX.Element {
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const focusNext = React.useRef<HTMLElement | null>(null)

  React.useEffect(() => {
    const next = focusNext
    return () => {
      if (focusFell()) next.current?.focus()
    }
  }, [])

  const takeOut = (button: HTMLElement): void => {
    // Not `disabled` while it runs: that would drop focus when it is refused.
    if (pending) return
    const line = button.closest('li')
    startTransition(async () => {
      const result = await takeOutOfSeries({ eventId }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        toast.error(actionErrorText(result?.error, TAKE_OUT_FAILED))
        return
      }
      toast.success(`Taken out of “${seriesTitle}”`)
      const row = line?.parentElement?.closest('li')
      focusNext.current = row?.querySelector<HTMLElement>('button[aria-controls]') ?? null
      router.refresh()
    })
  }

  return (
    <Button
      variant="outline"
      size="sm"
      className="min-h-11"
      aria-disabled={pending}
      aria-label={`Take out of series: ${title}`}
      onClick={(event) => takeOut(event.currentTarget)}
    >
      Take out of series
    </Button>
  )
}
