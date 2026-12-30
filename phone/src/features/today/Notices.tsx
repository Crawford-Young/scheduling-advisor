import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Button } from '@/components/Button'
import type { WeekState } from '@/data/week-state'
import { formatDayTitle, localDateOf } from '@/pure/days'
import { formatTime } from '@/pure/event-time'

type ReadyWeek = Extract<WeekState, { readonly status: 'ready' }>

const WHY = { offline: 'Offline.', failed: 'Could not refresh.' } as const

/** "Loaded at 7:40 AM.", with the day when that was not today. */
function loadedText({ loadedAtMs, today, timeZone, use24h }: ReadyWeek): string {
  const time = formatTime(new Date(loadedAtMs).toISOString(), timeZone, use24h)
  const date = localDateOf(loadedAtMs, timeZone)
  return date === today ? `Loaded at ${time}.` : `Loaded on ${formatDayTitle(date)} at ${time}.`
}

function Notice({ text }: { readonly text: string }): ReactElement {
  return (
    <Text
      accessibilityLiveRegion="polite"
      className="font-sans text-[13px] leading-[18px] text-muted-foreground"
    >
      {text}
    </Text>
  )
}

export interface NoticesProps {
  readonly week: ReadyWeek
}

/** Why what is shown may be old or not all of it. Nothing for a fresh, whole week. */
export function Notices({ week }: NoticesProps): ReactElement | null {
  const { stale, truncated, refresh } = week
  if (stale === null && !truncated) return null

  return (
    <View className="items-start gap-2 px-4 pb-3">
      {stale === null ? null : <Notice text={`${WHY[stale]} ${loadedText(week)}`} />}
      {stale === 'failed' ? <Button label="Try again" look="outline" onPress={refresh} /> : null}
      {truncated ? <Notice text="Some events are left out." /> : null}
    </View>
  )
}
