import type { ReactElement } from 'react'
import { Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { DemoBadge } from '@/components/DemoBadge'
import { buildHabits, loadedText } from '@/pure/habits'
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
  failed: "Your habits didn't load.",
} as const

function LoadFailed({ stale, retry }: Pick<HabitsProps, 'stale' | 'retry'>): ReactElement {
  return (
    <View className="flex-1 items-center justify-center gap-4">
      <Text className="text-center font-sans text-base text-foreground">
        {NOT_LOADED[stale ?? 'failed']}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={retry}
        className="min-h-11 items-center justify-center rounded-lg bg-accent px-6 py-2"
      >
        <Text className="font-sans-semibold text-base text-accent-foreground">Try again</Text>
      </Pressable>
    </View>
  )
}

function staleText(props: HabitsProps): string {
  const { stale, loadedAtMs, today, timeZone, use24h } = props
  const reason = stale === 'offline' ? 'Offline.' : "Couldn't update."
  const at =
    loadedAtMs === null ? 'before' : `at ${loadedText(loadedAtMs, today, timeZone, use24h)}`
  return `${reason} Showing what loaded ${at}.`
}

interface LoadedProps extends HabitsProps {
  readonly habits: Habits
}

function Loaded(props: LoadedProps): ReactElement {
  const { habits, stale, today, timeZone, use24h } = props
  const { line, rows } = buildHabits({ habits, today, timeZone, use24h })

  return (
    <>
      {stale === null ? null : (
        <Text className="pt-3 font-sans text-sm text-warning-text">{staleText(props)}</Text>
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
  const { habits, status, stale, retry } = props
  if (habits !== null) return <Loaded {...props} habits={habits} />
  return status === 'loading' ? <Skeleton /> : <LoadFailed stale={stale} retry={retry} />
}

export function HabitsScreen(props: HabitsProps): ReactElement {
  const insets = useSafeAreaInsets()
  const { color } = useTheme()

  return (
    <ScrollView
      testID="habits-scroll"
      className="flex-1 bg-background"
      contentContainerClassName="grow px-4 pb-4"
      contentContainerStyle={{ paddingTop: insets.top }}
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
        <Text accessibilityRole="header" className="shrink font-sans-bold text-3xl text-foreground">
          Habits
        </Text>
        {props.demo ? <DemoBadge /> : null}
      </View>
      {content(props)}
    </ScrollView>
  )
}
