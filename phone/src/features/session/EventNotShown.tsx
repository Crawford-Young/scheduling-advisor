import type { ReactElement } from 'react'
import { ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import type { EventState } from '@/data/useEvent'
import { ScreenHeader } from './ScreenHeader'
import { SessionSkeleton } from './SessionSkeleton'

const WHY = {
  offline: "You're offline, and this event isn't loaded yet.",
  failed: 'This event did not load.',
  gone: 'This event is no longer in your calendar.',
} as const

export interface EventNotShownProps {
  readonly state: Exclude<EventState, { readonly status: 'ready' }>
  readonly onBack: () => void
  readonly title?: string
}

/** In place of an event that is on its way, or that there is none of. */
export function EventNotShown({
  state,
  onBack,
  title = 'Session',
}: EventNotShownProps): ReactElement {
  const { top } = useSafeAreaInsets()

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: top }}>
      <ScreenHeader title={title} onBack={onBack} />
      {state.status === 'loading' ? (
        <SessionSkeleton />
      ) : (
        <ScrollView contentContainerClassName="items-start gap-4 px-4 pt-4">
          <Announced text={WHY[state.reason]} className="font-sans text-base text-foreground" />
          {state.reason === 'gone' ? (
            <Button label="Go back" look="outline" onPress={onBack} />
          ) : (
            <Button label="Try again" onPress={state.retry} />
          )}
        </ScrollView>
      )}
    </View>
  )
}
