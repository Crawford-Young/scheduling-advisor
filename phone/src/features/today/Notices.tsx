import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Notice, StaleNotice } from '@/components/StaleNotice'
import type { WeekState } from '@/data/week-state'

type ReadyWeek = Extract<WeekState, { readonly status: 'ready' }>

export interface NoticesProps {
  readonly week: ReadyWeek
}

/** Why what is shown may be old or not all of it. Nothing for a fresh, whole week. */
export function Notices({ week }: NoticesProps): ReactElement | null {
  const { stale, truncated } = week
  if (stale === null && !truncated) return null

  return (
    <View className="items-start gap-2 px-4 pb-3">
      {stale === null ? null : <StaleNotice {...week} stale={stale} />}
      {truncated ? <Notice text="Some events are left out." /> : null}
    </View>
  )
}
