import type { ReactElement, ReactNode } from 'react'
import { RefreshControl, ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { ScreenHeader } from '@/features/session/ScreenHeader'
import { useTheme } from '@/theme/useTheme'

const BOTTOM_ROOM = 24
const SKELETON_ROWS = [0, 1, 2]

/** What came of a write that did not get through. A lost answer looks the same as no network. */
export const NOT_SENT = {
  offline: "You're offline, so this may not have been sent.",
  failed: 'This did not go through.',
} as const

export interface FrameProps {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly onBack: () => void
  readonly refreshing: boolean
  readonly refresh: () => void
  readonly children: ReactNode
}

/** A screen over the tabs that can be pulled to load again. */
export function Frame(props: FrameProps): ReactElement {
  const { title, subtitle, onBack, refreshing, refresh, children } = props
  const { top, bottom } = useSafeAreaInsets()
  const { color } = useTheme()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: top }}>
      <ScreenHeader title={title} subtitle={subtitle} onBack={onBack} />
      <ScrollView
        contentContainerClassName="grow"
        contentContainerStyle={{ paddingBottom: bottom + BOTTOM_ROOM }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={refresh}
            tintColor={color('muted-foreground')}
            colors={[color('accent-text')]}
            progressBackgroundColor={color('surface')}
          />
        }
      >
        {children}
      </ScrollView>
    </View>
  )
}

/** Rows on their way. */
export function Skeleton({ label }: { readonly label: string }): ReactElement {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      className="gap-6 px-4 pt-4"
    >
      {SKELETON_ROWS.map((row) => (
        <View key={row} className="flex-row items-center gap-3">
          <View className="h-11 w-11 rounded-full bg-surface-raised" />
          <View className="flex-1 gap-2">
            <View className="h-4 w-1/2 rounded-sm bg-surface-raised" />
            <View className="h-3 w-3/4 rounded-sm bg-surface-raised" />
          </View>
        </View>
      ))}
    </View>
  )
}

export interface InsteadProps {
  readonly text: string
  readonly button: string
  readonly look?: 'solid' | 'outline'
  readonly onPress: () => void
}

/** In place of what did not load. */
export function Instead({ text, button, look = 'solid', onPress }: InsteadProps): ReactElement {
  return (
    <View className="flex-1 items-center justify-center gap-4 px-4">
      <Announced text={text} className="text-center font-sans text-base text-foreground" />
      <Button label={button} look={look} onPress={onPress} />
    </View>
  )
}
