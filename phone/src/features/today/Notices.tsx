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

/** The habit counts are older than the week they are shown with. */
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
  const older = showsCounts ? week.olderHabits : null
  // Counts as new as the week need no line of their own: the week's line speaks for them.
  const olderCounts = older !== null && older.loadedAtMs < week.loadedAtMs ? older : null
  if (stale === null && olderCounts === null && !truncated) return null

  return (
    <View className="items-start gap-2 px-4 pb-3">
      {stale === null ? null : <StaleNotice {...week} stale={stale} />}
      {olderCounts === null ? null : (
        <OlderCounts
          {...week}
          {...olderCounts}
          // A failed week has its own "Try again", which loads the counts too.
          failed={olderCounts.failed && stale !== 'failed'}
        />
      )}
      {truncated ? <Notice text="Some events are left out." /> : null}
    </View>
  )
}
