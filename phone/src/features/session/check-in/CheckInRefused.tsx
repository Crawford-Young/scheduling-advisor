import { useState, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import type { ErrorCode, SaveCheckInRequest } from '@/api/contract'
import { Button } from '@/components/Button'
import { isDoubleTap } from '@/pure/double-tap'
import type { ItemActual, ItemResult, PlanItem } from '@/pure/types'
import { CheckInScreen, SectionTitle } from './CheckInScreen'
import { ANSWER_CHOICES } from './DayCheckIn'
import { STATUS_CHOICES } from './ExerciseFields'

type RefusalCode = ErrorCode | 'kept_newer'

/** The rest are faults of the app, which the person can't mend by trying again. */
const REASONS: Readonly<Partial<Record<RefusalCode, string>>> = {
  kept_newer: 'A newer answer was already saved. Here is what you entered.',
  clock_ahead:
    "This phone's clock is ahead of the real time. Set it to the right time, then check in again.",
  not_found: 'This event is no longer in your calendar.',
  no_start_time: "This event no longer has a time, so it can't be checked in.",
  plan_mismatch:
    'The plan changed before your check-in arrived. Open the event again and check in with the new plan.',
  session_check_in_exists:
    'This event already has a check-in with its exercises, and that one stays.',
}
const APP_FAULT =
  'There was a problem in the app, and trying again may not help. Look for an update of the app.'

interface Entry {
  readonly name: string | null
  readonly answer: string
  readonly note: string | null | undefined
}

function counted(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

function numbersText(actual: ItemActual): string {
  switch (actual.kind) {
    case 'sets':
    case 'hold': {
      const numbers =
        actual.kind === 'sets'
          ? `${actual.reps.join(', ')} reps`
          : `${actual.holdSec.join(', ')} seconds`
      return actual.weight === undefined ? numbers : `${numbers}, ${actual.weight}`
    }
    case 'duration':
      return counted(actual.minutes, 'minute')
    case 'intervals':
    case 'circuit':
      return counted(actual.rounds, 'round')
  }
}

function entryOf(result: ItemResult, index: number, items: readonly PlanItem[]): Entry {
  const { itemId, status, actual, note } = result
  const { label } = STATUS_CHOICES.find((choice) => choice.value === status)!
  return {
    name: items.find((item) => item.id === itemId)?.name ?? `Exercise ${index + 1}`,
    answer: actual === undefined ? label : `${label}: ${numbersText(actual)}`,
    note,
  }
}

function entriesOf(request: SaveCheckInRequest, items: readonly PlanItem[]): readonly Entry[] {
  if (request.kind === 'session') {
    return request.results.map((result, index) => entryOf(result, index, items))
  }
  const { label } = ANSWER_CHOICES.find((choice) => choice.value === request.answer)!
  return [{ name: null, answer: label, note: request.note }]
}

/** `close`, but not under the second half of the tap that this came up under. */
export function useNotAtOnce(close: () => void): () => void {
  const [upSinceMs] = useState(() => Date.now())
  return () => {
    if (!isDoubleTap(upSinceMs, Date.now())) close()
  }
}

export interface CheckInRefusedProps {
  /** The name of the event, when it is known. */
  readonly title: string | undefined
  /** The server's reason; undefined when its answer had none. */
  readonly code: RefusalCode | undefined
  /** What was sent, and is now dropped. */
  readonly request: SaveCheckInRequest
  /** The exercises as last known, for their names. One that is gone gets a number. */
  readonly items: readonly PlanItem[]
  readonly onClose: () => void
}

/** The server turned a check-in down for good: why, and what was in it, to enter it again. */
export function CheckInRefused({
  title,
  code,
  request,
  items,
  onClose,
}: CheckInRefusedProps): ReactElement {
  const closeOnTap = useNotAtOnce(onClose)
  const reason = code === undefined ? undefined : REASONS[code]

  return (
    <CheckInScreen
      heading="Check-in not accepted"
      subtitle={title}
      footer={<Button size="large" label="OK" onPress={closeOnTap} />}
    >
      <Text className="pt-2 font-sans text-base text-foreground">{reason ?? APP_FAULT}</Text>
      <SectionTitle text="What you entered" />
      {entriesOf(request, items).map(({ name, answer, note }, index) => (
        <View key={index} accessible className="gap-0.5 border-b border-border py-3">
          {name === null ? null : (
            <Text className="font-sans-medium text-[15px] text-foreground">{name}</Text>
          )}
          <Text className="font-sans text-[15px] text-foreground">{answer}</Text>
          {note ? <Text className="font-sans text-sm text-muted-foreground">{note}</Text> : null}
        </View>
      ))}
    </CheckInScreen>
  )
}
