import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Button } from '@/components/Button'
import { Notice, StaleNotice, whenLoaded } from '@/components/StaleNotice'
import type { OlderHabits, WeekState } from '@/data/week-state'

type ReadyWeek = Extract<WeekState, { readonly status: 'ready' }>

export interface NoticesProps {
  readonly week: ReadyWeek
  /** Some habit on screen says how often it was done this week. */
  readonly showsCounts: boolean
}

type OlderCountsProps = Pick<ReadyWeek, 'today' | 'timeZone' | 'use24h' | 'refresh'> & OlderHabits

/** The week is fresh, and its habit counts are not. */
function OlderCounts(props: OlderCountsProps): ReactElement {
  const { failed, refresh } = props

  return (
    <>
      <Notice text={`Habit counts loaded ${whenLoaded(props)}.`} />
      {failed ? <Button label="Try again" look="outline" onPress={refresh} /> : null}
    </>
  )
}

/** Why what is shown may be old or not all of it. Nothing for a fresh, whole week. */
export function Notices({ week, showsCounts }: NoticesProps): ReactElement | null {
  const { stale, truncated } = week
  // A stale week's own line already speaks for all of the screen.
  const olderCounts = stale === null && showsCounts ? week.olderHabits : null
  if (stale === null && olderCounts === null && !truncated) return null

  return (
    <View className="items-start gap-2 px-4 pb-3">
      {stale === null ? null : <StaleNotice {...week} stale={stale} />}
      {olderCounts === null ? null : <OlderCounts {...week} {...olderCounts} />}
      {truncated ? <Notice text="Some events are left out." /> : null}
    </View>
  )
}
