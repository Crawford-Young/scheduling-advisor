import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Button } from '@/components/Button'
import { LEFT_OUT, Notice, olderCountsText, StaleNotice } from '@/components/StaleNotice'
import { countsOlderThan } from '@/data/older-habits'
import type { WeekState } from '@/data/week-state'

type ReadyWeek = Extract<WeekState, { readonly status: 'ready' }>

export interface NoticesProps {
  readonly week: ReadyWeek
  /** Some habit on screen says how often it was done this week. */
  readonly showsCounts: boolean
}

/** Why what is shown may be old or not all of it. Nothing for a fresh, whole week. */
export function Notices({ week, showsCounts }: NoticesProps): ReactElement | null {
  const { stale, refresh } = week
  const olderCounts = showsCounts ? countsOlderThan(week.loadedAtMs, week.olderHabits) : null
  const mayMiss = week.truncated || week.incomplete
  if (stale === null && olderCounts === null && !mayMiss) return null
  // A failed week has its own button, which loads the counts too.
  const helpsToTry =
    (stale === null && week.incomplete) || (stale !== 'failed' && olderCounts?.failed === true)

  return (
    <View className="items-start gap-2 px-4 pb-3">
      {stale === null ? null : <StaleNotice {...week} stale={stale} />}
      {olderCounts === null ? null : <Notice text={olderCountsText({ ...week, ...olderCounts })} />}
      {mayMiss ? <Notice text={LEFT_OUT} /> : null}
      {helpsToTry ? <Button label="Try again" look="outline" onPress={refresh} /> : null}
    </View>
  )
}
