import { useState, type ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronLeft, ChevronRight } from 'lucide-react-native'
import { useLocalSearchParams } from 'expo-router'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { DayTitle } from '@/components/DayTitle'
import { StaleNotice } from '@/components/StaleNotice'
import { useLeave } from '@/components/useLeave'
import { useData } from '@/data/DataProvider'
import { useFriendWeek, useFriendWrites } from '@/data/friends'
import { IconButton } from '@/features/calendar/IconButton'
import { Sheet, SheetHost } from '@/features/calendar/Sheet'
import { addDays } from '@/pure/days'
import { friendDays, nameOf, weekLabel, type FriendRow } from '@/pure/friends'
import type { FriendPublicEvent } from '@/pure/types'
import { eventColor } from '@/theme/event-colors'
import { useTheme } from '@/theme/useTheme'
import { Frame, Instead, Skeleton } from './Frame'
import { FriendEvent } from './FriendEvent'
import { handleOf } from './Person'
import { RemoveQuestion } from './RemoveQuestion'

const DAYS_PER_WEEK = 7

const NOT_LOADED = {
  offline: "You're offline and this week isn't loaded yet.",
  failed: 'This week did not load.',
} as const

interface RowProps {
  readonly row: FriendRow
  readonly onOpen: (event: FriendPublicEvent) => void
}

function Row({ row, onOpen }: RowProps): ReactElement {
  const { color, scheme } = useTheme()
  const { event, title, line } = row
  const label = `${title}, ${line}`
  const isPublic = event.kind === 'public'
  const fill = isPublic
    ? eventColor({ color: event.color, colorHex: null }, scheme)
    : color('muted-foreground')
  const look = 'min-h-14 flex-row gap-3 px-4 py-2'
  const words = (
    <>
      <View className="w-1 rounded-full" style={{ backgroundColor: fill }} />
      <View className="flex-1 justify-center">
        <Text
          className={`text-base leading-[22px] ${
            isPublic ? 'font-sans-semibold text-foreground' : 'font-sans text-muted-foreground'
          }`}
        >
          {title}
        </Text>
        <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">{line}</Text>
      </View>
    </>
  )

  if (!isPublic) {
    return (
      <View accessible accessibilityLabel={label} className={look}>
        {words}
      </View>
    )
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => onOpen(event)}
      className={`${look} active:bg-surface`}
    >
      {words}
    </Pressable>
  )
}

interface WeekBarProps {
  readonly weekStart: string
  readonly thisWeek: string
  readonly today: string
  /** Null is this week, also when that is another one tomorrow. */
  readonly onChoose: (weekStart: string | null) => void
}

function WeekBar({ weekStart, thisWeek, today, onChoose }: WeekBarProps): ReactElement {
  const by = (days: number): void => {
    const next = addDays(weekStart, days)
    onChoose(next === thisWeek ? null : next)
  }

  return (
    <View className="border-b border-border px-2 pb-2">
      <View className="flex-row items-center">
        <IconButton label="Previous week" Icon={ChevronLeft} onPress={() => by(-DAYS_PER_WEEK)} />
        <View className="flex-1">
          <Announced
            text={weekLabel(weekStart, today)}
            className="text-center font-sans-semibold text-base text-foreground"
          />
        </View>
        <IconButton label="Next week" Icon={ChevronRight} onPress={() => by(DAYS_PER_WEEK)} />
      </View>
      {weekStart === thisWeek ? null : (
        <Button
          label="This week"
          look="outline"
          className="self-center"
          onPress={() => onChoose(null)}
        />
      )}
    </View>
  )
}

/** With the zone it was shown in, since the week behind it can move on. */
interface Opened {
  readonly event: FriendPublicEvent
  readonly timeZone: string
}

function FriendWeek({ friendshipId }: { readonly friendshipId: string }): ReactElement {
  const leave = useLeave('/friends')
  const { today } = useData()
  const [chosen, setChosen] = useState<string | null>(null)
  const [open, setOpen] = useState<Opened | 'remove' | null>(null)
  const [removed, setRemoved] = useState(false)
  const state = useFriendWeek(friendshipId, chosen)
  const { status, week, person, stale, loadedAtMs, refreshing, refresh, use24h } = state
  const { remove } = useFriendWrites()
  const name = person === null ? 'Friend' : nameOf(person)

  function days(): ReactElement {
    if (week === null) {
      if (status === 'loading') return <Skeleton label="Loading this week" />
      const why = NOT_LOADED[stale === 'offline' ? 'offline' : 'failed']
      return <Instead text={why} button="Try again" onPress={refresh} />
    }
    const shown = friendDays(week, today, use24h)
    return (
      <>
        {stale === null ? null : (
          <View className="items-start gap-2 px-4 pt-3">
            <StaleNotice
              {...{ stale, loadedAtMs, today, use24h, refresh, timeZone: week.timeZone }}
            />
          </View>
        )}
        {shown.length === 0 ? (
          <View className="flex-1 items-center justify-center px-4 py-10">
            <Text className="text-center font-sans text-base text-muted-foreground">
              Nothing to show this week.
            </Text>
          </View>
        ) : null}
        {shown.map(({ date, title, subtitle, rows }, index) => (
          <View key={date} className="pb-2">
            <DayTitle date={date} title={title} subtitle={subtitle} divided={index > 0} />
            {rows.map((row) => (
              <Row
                key={row.key}
                row={row}
                onOpen={(event) => setOpen({ event, timeZone: week.timeZone })}
              />
            ))}
          </View>
        ))}
      </>
    )
  }

  function content(): ReactElement | null {
    // On its way out: there is nothing more to say.
    if (removed) return null
    if (status === 'gone') {
      return (
        <Instead text="This week can't be shown." button="Go back" look="outline" onPress={leave} />
      )
    }
    return (
      <>
        <WeekBar
          weekStart={state.weekStart}
          thisWeek={state.thisWeek}
          today={today}
          onChoose={setChosen}
        />
        {days()}
        {person === null ? null : (
          <View className="items-start px-4 pt-6">
            <Button label="Remove friend" look="danger" onPress={() => setOpen('remove')} />
          </View>
        )}
      </>
    )
  }

  function sheet(): ReactElement | null {
    if (open === null || removed || status === 'gone') return null
    const onClose = (): void => setOpen(null)
    if (open !== 'remove') {
      return (
        <Sheet onClose={onClose}>
          <FriendEvent {...open} today={today} use24h={use24h} />
        </Sheet>
      )
    }
    return (
      <RemoveQuestion
        name={name}
        remove={() => remove(friendshipId)}
        onRemoved={() => {
          setRemoved(true)
          leave()
        }}
        onClose={onClose}
      />
    )
  }

  return (
    <>
      <Frame
        title={name}
        subtitle={person === null ? undefined : handleOf(person)}
        onBack={leave}
        refreshing={refreshing}
        refresh={refresh}
      >
        {content()}
      </Frame>
      <SheetHost>{sheet()}</SheetHost>
    </>
  )
}

/** What a friend shares of one week. Other people's data: held in memory only. */
export function FriendWeekScreen(): ReactElement {
  const { friendshipId } = useLocalSearchParams<{ friendshipId: string }>()
  // A link can bring another friend to the same screen.
  return <FriendWeek key={friendshipId} friendshipId={friendshipId} />
}
