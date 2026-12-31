import type { ReactElement } from 'react'
import { Image, ScrollView, Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { StepGlyph } from '@/components/StepGlyph'
import type { NextOfHabit, NextUp } from '@/pure/after-check-in'
import type { WeekProgress } from '@/pure/week-progress'
import type { Answer } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'
import avatar from '../../../../assets/cy-avatar.png'
import { Confetti } from './Confetti'

const AVATAR_SIZE = 144
const AVATAR_BORDER = 1
/** The picture sits a little low in its round frame. */
const PICTURE = {
  width: AVATAR_SIZE - 2 * AVATAR_BORDER,
  height: AVATAR_SIZE - 2 * AVATAR_BORDER,
  transform: [{ translateY: 6 }],
}
const CIRCLE_SIZE = 44
/** A weekday's name has to stay inside its circle. */
const CIRCLE_TEXT_SCALE = 1.4
const NEXT_ICON_BOX = 44
const CIRCLE_ICON_SIZE = 20
const FOOTER_PADDING = 12
/** The count's text ends with this, and the heading has no room for it. */
const WEEK_ENDING = / this week$/

const DELIVERY = {
  sent: 'Your check-in is saved.',
  waiting: 'Saved on this phone. It will be sent as soon as it can be.',
} as const
const KEPT_NEWER = 'This event already had a newer check-in, and that one stays.'

interface WeekCirclesProps {
  readonly segments: number
  readonly filled: number
  /** The weekday of the next one, for the first open circle. */
  readonly day: string | null
}

function WeekCircles({ segments, filled, day }: WeekCirclesProps): ReactElement {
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
            className="items-center justify-center rounded-full border-2 border-dashed border-input"
            style={{ width: CIRCLE_SIZE, height: CIRCLE_SIZE }}
          >
            {index === filled && day !== null ? (
              <Text
                maxFontSizeMultiplier={CIRCLE_TEXT_SCALE}
                className="font-sans text-[13px] leading-[18px] text-muted-foreground"
              >
                {day}
              </Text>
            ) : null}
          </View>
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
  /** When the habit comes again. */
  readonly again: NextOfHabit | null
  /** What is next today. */
  readonly next: NextUp | null
  /** Whether the check-in reached the server or waits on the phone. */
  readonly delivery: keyof typeof DELIVERY
  /** The event had a newer check-in, and `answer` is that one's. */
  readonly keptNewer?: boolean
  readonly closeLabel?: string
  readonly onClose: () => void
}

/** After a check-in: how the week stands, and where the check-in is. */
export function SessionDone({
  answer,
  progress,
  again,
  next,
  delivery,
  keptNewer = false,
  closeLabel = 'Back to Today',
  onClose,
}: SessionDoneProps): ReactElement {
  const insets = useSafeAreaInsets()
  const did = answer === 'did'
  const praise =
    progress === null ? "That's done" : `That's ${progress.text.replace(WEEK_ENDING, '')}`

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <ScrollView className="flex-1" contentContainerClassName="items-stretch px-4 pb-6 pt-14">
        {did ? <Confetti /> : null}
        <View
          aria-hidden
          className={`self-center overflow-hidden rounded-full bg-surface ${
            did ? 'border-accent' : 'border-input'
          }`}
          style={{ width: AVATAR_SIZE, height: AVATAR_SIZE, borderWidth: AVATAR_BORDER }}
        >
          <Image source={avatar} accessible={false} style={PICTURE} />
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
        {again === null ? null : (
          <Text className="pt-1 text-center font-sans text-base text-muted-foreground">
            {again.text}
          </Text>
        )}
        {progress === null || progress.segments === null ? null : (
          <WeekCircles
            segments={progress.segments}
            filled={progress.filled}
            day={again?.day ?? null}
          />
        )}
        {next === null ? null : (
          <View
            accessible
            accessibilityLabel={`Next, ${next.title}, ${next.timeText}`}
            className="mt-8 flex-row items-center gap-3 rounded-xl border border-border bg-surface px-3.5 py-3"
          >
            <View
              className="items-center justify-center rounded-full bg-surface-raised"
              style={{ width: NEXT_ICON_BOX, height: NEXT_ICON_BOX }}
            >
              <StepGlyph icon={next.icon} color="foreground" />
            </View>
            <View className="flex-1">
              <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
                Next
              </Text>
              <Text className="font-sans-semibold text-base leading-[22px] text-foreground">
                {next.title}
              </Text>
            </View>
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {next.timeText}
            </Text>
          </View>
        )}
      </ScrollView>
      <View
        className="gap-3 px-4"
        style={{ paddingTop: FOOTER_PADDING, paddingBottom: insets.bottom + FOOTER_PADDING }}
      >
        <Announced
          text={keptNewer ? KEPT_NEWER : DELIVERY[delivery]}
          className="text-center font-sans text-[13px] leading-[18px] text-muted-foreground"
        />
        <Button size="large" label={closeLabel} onPress={onClose} />
      </View>
    </View>
  )
}
