import type { ReactElement } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { WeekProgress } from '@/pure/today'
import type { Answer } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'
import { BigButton } from './CheckInScreen'
import { Confetti } from './Confetti'

const BADGE_SIZE = 96
const BADGE_ICON_SIZE = 44
const CIRCLE_SIZE = 40
const CIRCLE_ICON_SIZE = 20
const FOOTER_PADDING = 12
/** The count's text ends with this, and the heading has no room for it. */
const WEEK_ENDING = / this week$/

const DELIVERY = {
  sent: 'Your check-in is saved.',
  waiting: "Saved on this phone. It will be sent when you're online.",
} as const

function WeekCircles({ segments, filled }: { readonly segments: number; readonly filled: number }) {
  const { color } = useTheme()

  return (
    // The heading says the same in words.
    <View aria-hidden className="flex-row flex-wrap justify-center gap-2 pt-5">
      {Array.from({ length: segments }, (_, index) =>
        index < filled ? (
          <View
            key={index}
            testID="circle-filled"
            className="items-center justify-center rounded-full bg-accent"
            style={{ width: CIRCLE_SIZE, height: CIRCLE_SIZE }}
          >
            <Check size={CIRCLE_ICON_SIZE} color={color('accent-foreground')} />
          </View>
        ) : (
          <View
            key={index}
            testID="circle-open"
            className="rounded-full border-2 border-dashed border-input"
            style={{ width: CIRCLE_SIZE, height: CIRCLE_SIZE }}
          />
        ),
      )}
    </View>
  )
}

export interface SessionDoneProps {
  /** Whether any of it was done. A skipped session is not cheered. */
  readonly answer: Answer
  /** The week's count with this check-in in it. */
  readonly progress: WeekProgress | null
  /** What comes next and when, or null for nothing. */
  readonly next: string | null
  /** Whether the check-in reached the server or waits on the phone. */
  readonly delivery: keyof typeof DELIVERY
  readonly onClose: () => void
}

/** After a check-in: how the week stands, and where the check-in is. */
export function SessionDone({
  answer,
  progress,
  next,
  delivery,
  onClose,
}: SessionDoneProps): ReactElement {
  const insets = useSafeAreaInsets()
  const { color } = useTheme()
  const did = answer === 'did'
  const praise =
    progress === null ? "That's done" : `That's ${progress.text.replace(WEEK_ENDING, '')}`

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <ScrollView className="flex-1" contentContainerClassName="items-stretch px-4 pb-6 pt-14">
        {did ? <Confetti /> : null}
        <View
          aria-hidden
          className={`items-center justify-center self-center rounded-full border ${
            did ? 'border-accent bg-accent-subtle' : 'border-border bg-surface-raised'
          }`}
          style={{ width: BADGE_SIZE, height: BADGE_SIZE }}
        >
          <Check
            size={BADGE_ICON_SIZE}
            color={color(did ? 'accent-subtle-foreground' : 'muted-foreground')}
          />
        </View>
        <Text
          accessibilityRole="header"
          className="pt-6 text-center font-sans-bold text-[28px] leading-9 text-foreground"
        >
          {did ? praise : 'Checked in'}
        </Text>
        {!did && progress !== null ? (
          <Text className="pt-1 text-center font-sans text-base text-muted-foreground">
            {progress.text}
          </Text>
        ) : null}
        <Text
          accessibilityLiveRegion="polite"
          className="pt-1 text-center font-sans text-base text-muted-foreground"
        >
          {DELIVERY[delivery]}
        </Text>
        {progress === null || progress.segments === null ? null : (
          <WeekCircles segments={progress.segments} filled={progress.filled} />
        )}
        {next === null ? null : (
          <View
            accessible
            className="mt-8 gap-0.5 rounded-xl border border-border bg-surface px-4 py-3"
          >
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">Next</Text>
            <Text className="font-sans-semibold text-base text-foreground">{next}</Text>
          </View>
        )}
      </ScrollView>
      <View
        className="px-4"
        style={{ paddingTop: FOOTER_PADDING, paddingBottom: insets.bottom + FOOTER_PADDING }}
      >
        <BigButton label="Back to Today" onPress={onClose} />
      </View>
    </View>
  )
}
