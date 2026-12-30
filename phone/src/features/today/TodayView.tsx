import { useState, type ReactElement, type ReactNode } from 'react'
import { RefreshControl, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { DemoBadge } from '@/components/DemoBadge'
import type { WeekState } from '@/data/week-state'
import { formatDayLabel, formatDayTitle } from '@/pure/days'
import { buildDay, datesWithEvents, type Day } from '@/pure/today'
import { useTheme } from '@/theme/useTheme'
import { CyLine } from './CyLine'
import { DayStrip } from './DayStrip'
import { HabitPath } from './HabitPath'
import { Notices } from './Notices'
import { RestOfDay } from './RestOfDay'

const SKELETON_STEPS = 3

interface Marked {
  /** The events are made up, which every state of the screen says. */
  readonly demo: boolean
}

interface Topped {
  /** Above the day, and scrolled with it. */
  readonly first?: ReactNode
}

interface TitleProps {
  readonly text: string
  readonly spoken?: string
  readonly demo: boolean
}

function Title({ text, spoken, demo }: TitleProps): ReactElement {
  return (
    <View className="flex-row flex-wrap items-center gap-x-2.5 px-4 pb-2.5 pt-3">
      <Text
        accessibilityRole="header"
        accessibilityLabel={spoken}
        className="shrink font-sans-bold text-[22px] leading-[30px] tracking-[-0.44px] text-foreground"
      >
        {text}
      </Text>
      {demo ? <DemoBadge /> : null}
    </View>
  )
}

/** The shape of the day, still: nothing here moves. */
function Loading({ demo }: Marked): ReactElement {
  return (
    <View>
      {/* Outside the progress bar, which is read as one thing. */}
      {demo ? (
        <View className="items-start px-4 pt-3">
          <DemoBadge />
        </View>
      ) : null}
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel="Loading your day"
        className="gap-5 px-4 pt-3"
      >
        <View className="h-[30px] w-1/2 rounded-md bg-surface-raised" />
        <View className="h-14 rounded-lg bg-surface-raised" />
        {Array.from({ length: SKELETON_STEPS }, (_, index) => (
          <View key={index} className="flex-row items-center gap-3.5">
            <View className="h-14 w-14 rounded-full bg-surface-raised" />
            <View className="h-10 flex-1 rounded-md bg-surface-raised" />
          </View>
        ))}
      </View>
    </View>
  )
}

const NOT_LOADED = {
  'offline-week': "You're offline. This week isn't loaded yet and needs a connection.",
  offline: "You're offline and nothing is saved yet.",
  failed: 'Your day did not load.',
} as const

interface LoadFailedProps extends Marked, Topped {
  readonly week: Extract<WeekState, { readonly status: 'error' }>
}

function LoadFailed({ week: { reason, retry }, demo, first }: LoadFailedProps): ReactElement {
  return (
    <ScrollView>
      {first}
      <Title text="Today" demo={demo} />
      <View className="items-start gap-4 px-4">
        <Announced text={NOT_LOADED[reason]} className="font-sans text-base text-foreground" />
        <Button label="Try again" onPress={retry} />
      </View>
    </ScrollView>
  )
}

function lineOf({ path, rest, line }: Day, isToday: boolean): string {
  if (path.length > 0 || rest.length > 0) return line
  return isToday ? 'Nothing planned today.' : 'Nothing planned on this day.'
}

interface LoadedProps extends Marked, Topped {
  readonly week: Extract<WeekState, { readonly status: 'ready' }>
}

function Loaded({ week, demo, first }: LoadedProps): ReactElement {
  const { color } = useTheme()
  const { events, habits, today, nowMs, timeZone, use24h, refreshing, refresh } = week
  // A choice counts on the day it was made: at midnight the screen moves on to the new today.
  const [choice, setChoice] = useState({ madeOn: today, date: today })
  const date = choice.madeOn === today ? choice.date : today
  const day = buildDay({ events, habits, date, nowMs, timeZone, use24h })

  return (
    <ScrollView
      testID="today-scroll"
      contentContainerClassName="pb-6"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={refresh}
          tintColor={color('muted-foreground')}
          colors={[color('accent-text')]}
          progressBackgroundColor={color('surface-raised')}
        />
      }
    >
      {first}
      <Title text={formatDayTitle(date)} spoken={formatDayLabel(date)} demo={demo} />
      <DayStrip
        today={today}
        selected={date}
        busy={datesWithEvents(events, timeZone)}
        onSelect={(chosen) => setChoice({ madeOn: today, date: chosen })}
      />
      <Notices week={week} showsCounts={day.path.some(({ progress }) => progress !== null)} />
      <CyLine line={lineOf(day, date === today)} />
      {day.path.length > 0 ? <HabitPath steps={day.path} /> : null}
      {day.rest.length > 0 ? <RestOfDay rows={day.rest} /> : null}
    </ScrollView>
  )
}

function content(week: WeekState, demo: boolean, first: ReactNode): ReactNode {
  switch (week.status) {
    case 'loading':
      return <Loading demo={demo} />
    case 'error':
      return <LoadFailed week={week} demo={demo} first={first} />
    case 'ready':
      return <Loaded week={week} demo={demo} first={first} />
  }
}

export interface TodayViewProps extends Topped {
  readonly demo?: boolean
  readonly week: WeekState
}

/** One day of the week: Cy's line, the habits as a path, and everything else below. */
export function TodayView({ week, demo = false, first }: TodayViewProps): ReactElement {
  const insets = useSafeAreaInsets()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      {content(week, demo, first)}
    </View>
  )
}
