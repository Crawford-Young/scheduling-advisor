import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Button } from '@/components/Button'
import { useData } from '@/data/DataProvider'
import { todayIn } from '@/pure/days'
import { endedAt, lasting, lengthOfDraft, lengthsWith, slotsOf, startedAt } from '@/pure/event-form'
import { lengthText } from '@/pure/event-time'
import { nextFreeStart, slotOf, timedAt, type Slot } from '@/pure/event-times'
import type { EventClock } from '../ChangeFlow'
import { MonthGrid } from '../MonthGrid'
import { Chip } from './Chip'
import { TimeChoice } from './TimeChoice'
import type { EventForm } from './useEventForm'

export type WhenPart = 'start' | 'end' | 'length'

const TITLES: Readonly<Record<WhenPart, string>> = {
  start: 'Starts',
  end: 'Ends',
  length: 'Length',
}

export interface WhenPanelProps extends EventClock {
  readonly part: WhenPart
  readonly form: EventForm
  readonly onDone: () => void
}

/** One part of an event's time, in the place of its form. What is tapped counts at once. */
export function WhenPanel({ part, form, timeZone, use24h, onDone }: WhenPanelProps): ReactElement {
  const { nowMs } = useData()
  const { draft, change } = form

  function body(): ReactElement {
    if (part === 'length') {
      const length = lengthOfDraft(draft, timeZone)
      return (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="Length"
          className="flex-row flex-wrap gap-2"
        >
          {lengthsWith(length).map((minutes) => (
            <Chip
              key={minutes}
              role="radio"
              text={lengthText(minutes)}
              checked={minutes === length}
              onPress={() => {
                change((now) => lasting(now, minutes, timeZone))
                onDone()
              }}
            />
          ))}
        </View>
      )
    }

    const { start, end } = slotsOf(draft, timeZone)
    const from = start ?? nextFreeStart(nowMs, timeZone)
    const slot = part === 'start' ? from : (end ?? slotOf(timedAt(from, timeZone).endAt, timeZone))
    const put = (to: Slot): void =>
      change((now) => (part === 'start' ? startedAt : endedAt)(now, to, timeZone))
    return (
      <View className="gap-4">
        {draft.allDay ? null : (
          <TimeChoice
            minute={slot.minute}
            use24h={use24h}
            onPick={(minute) => put({ ...slot, minute })}
          />
        )}
        <MonthGrid
          date={slot.day}
          today={todayIn(nowMs, timeZone)}
          onPick={(day) => put({ ...slot, day })}
        />
      </View>
    )
  }

  return (
    <View className="gap-3 pb-2">
      <View className="flex-row items-center justify-between">
        <Text accessibilityRole="header" className="font-sans-semibold text-lg text-foreground">
          {TITLES[part]}
        </Text>
        <Button label="Done" onPress={onDone} />
      </View>
      {body()}
    </View>
  )
}
