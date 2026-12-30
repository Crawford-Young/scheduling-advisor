import type { ReactElement } from 'react'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { formatDayTitle, localDateOf } from '@/pure/days'
import { formatTime } from '@/pure/event-time'

const WHY = { offline: 'Offline. ', failed: 'Could not refresh. ', kept: '' } as const

export interface StaleNoticeProps {
  /** `kept`: read from the phone, and being loaded. */
  readonly stale: keyof typeof WHY
  readonly loadedAtMs: number
  /** YYYY-MM-DD in `timeZone`. */
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
  readonly refresh: () => void
}

type LoadTime = Pick<StaleNoticeProps, 'loadedAtMs' | 'today' | 'timeZone' | 'use24h'>

/** "at 7:40 AM", with the day when that was not today. */
function whenLoaded({ loadedAtMs, today, timeZone, use24h }: LoadTime): string {
  const time = formatTime(new Date(loadedAtMs).toISOString(), timeZone, use24h)
  const date = localDateOf(loadedAtMs, timeZone)
  return date === today ? `at ${time}` : `on ${formatDayTitle(date)} at ${time}`
}

/** "Offline. Loaded at 7:40 AM.": why what is shown may be old. */
export function staleText(props: Omit<StaleNoticeProps, 'refresh'>): string {
  return `${WHY[props.stale]}Loaded ${whenLoaded(props)}.`
}

/** For habit counts that are older than the events around them. */
export function olderCountsText(props: LoadTime): string {
  return `Habit counts loaded ${whenLoaded(props)}.`
}

/** Some events may be missing. */
export const LEFT_OUT = 'Some events are left out.'

/** A quiet line about what is shown. */
export function Notice({ text }: { readonly text: string }): ReactElement {
  return (
    <Announced text={text} className="font-sans text-[13px] leading-[18px] text-muted-foreground" />
  )
}

/** Why what is shown may be old, with a way to try again after a failure. */
export function StaleNotice(props: StaleNoticeProps): ReactElement {
  const { stale, refresh } = props

  return (
    <>
      <Notice text={staleText(props)} />
      {stale === 'failed' ? <Button label="Try again" look="outline" onPress={refresh} /> : null}
    </>
  )
}
