import type { ReactElement } from 'react'
import { RefreshControl, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { DemoBadge } from '@/components/DemoBadge'
import { StaleNotice } from '@/components/StaleNotice'
import { buildHabits } from '@/pure/habits'
import type { Habits } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'
import { HabitRowView } from './HabitRowView'
import type { HabitsProps } from './types'

const SKELETON_ROWS = [0, 1, 2]

function Skeleton(): ReactElement {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading your habits"
      className="gap-6 pt-6"
    >
      {SKELETON_ROWS.map((row) => (
        <View key={row} className="flex-row gap-3">
          <View className="h-12 w-12 rounded-full bg-surface-raised" />
          <View className="flex-1 gap-2 pt-1">
            <View className="h-4 w-1/2 rounded-sm bg-surface-raised" />
            <View className="h-3 w-3/4 rounded-sm bg-surface-raised" />
          </View>
        </View>
      ))}
    </View>
  )
}

const NOT_LOADED = {
  offline: "You're offline and your habits aren't saved yet.",
  failed: 'Your habits did not load.',
} as const

function LoadFailed({ stale, refresh }: Pick<HabitsProps, 'stale' | 'refresh'>): ReactElement {
  return (
    <View className="flex-1 items-center justify-center gap-4">
      <Announced
        text={NOT_LOADED[stale === 'offline' ? 'offline' : 'failed']}
        className="text-center font-sans text-base text-foreground"
      />
      <Button label="Try again" onPress={refresh} />
    </View>
  )
}

interface LoadedProps extends HabitsProps {
  readonly habits: Habits
}

function Loaded(props: LoadedProps): ReactElement {
  const { habits, stale, loadedAtMs, refresh, today, nowMs, timeZone, use24h } = props
  const { line, rows } = buildHabits({ habits, today, nowMs, timeZone, use24h })

  return (
    <>
      {stale === null ? null : (
        <View className="items-start gap-2 pt-3">
          <StaleNotice
            stale={stale}
            loadedAtMs={loadedAtMs}
            today={today}
            timeZone={timeZone}
            use24h={use24h}
            refresh={refresh}
          />
        </View>
      )}
      {rows.length === 0 ? (
        <View className="flex-1 items-center justify-center">
          <Text className="text-center font-sans text-base text-muted-foreground">
            No habits yet. Make one on the Cybond site.
          </Text>
        </View>
      ) : (
        <View className="pt-3">
          <Text className="pb-2 font-sans text-base text-foreground">{line}</Text>
          {rows.map((row) => (
            <HabitRowView key={row.id} row={row} />
          ))}
        </View>
      )}
    </>
  )
}

function content(props: HabitsProps): ReactElement {
  const { habits, status, stale, refresh } = props
  if (habits !== null) return <Loaded {...props} habits={habits} />
  return status === 'loading' ? <Skeleton /> : <LoadFailed stale={stale} refresh={refresh} />
}

export function HabitsScreen(props: HabitsProps): ReactElement {
  const insets = useSafeAreaInsets()
  const { color } = useTheme()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <ScrollView
        testID="habits-scroll"
        contentContainerClassName="grow px-4 pb-4"
        refreshControl={
          <RefreshControl
            refreshing={props.refreshing}
            onRefresh={props.refresh}
            tintColor={color('muted-foreground')}
            colors={[color('accent-text')]}
            progressBackgroundColor={color('surface')}
          />
        }
      >
        <View className="flex-row flex-wrap items-center gap-x-2.5 pt-4">
          <Text
            accessibilityRole="header"
            className="shrink font-sans-bold text-[22px] leading-[30px] tracking-[-0.44px] text-foreground"
          >
            Habits
          </Text>
          {props.demo ? <DemoBadge /> : null}
        </View>
        {content(props)}
      </ScrollView>
    </View>
  )
}
