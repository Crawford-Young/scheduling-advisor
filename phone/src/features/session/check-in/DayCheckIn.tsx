import { useState, type ReactElement } from 'react'
import { View } from 'react-native'
import { Button } from '@/components/Button'
import { cleanText } from '@/pure/check-in-draft'
import type { Answer, DayCheckIn as StoredCheckIn } from '@/pure/types'
import { CheckInScreen, Problem, SectionTitle } from './CheckInScreen'
import { ChoiceRow, type Choice } from './ChoiceRow'
import { MAX_NOTE_LENGTH, type SaveDayCheckIn } from './requests'
import { TextField } from './TextField'
import { announce, useGuardedBack, useSaveOnce } from './useCheckInForm'

const QUESTION = 'How did it go?'
const NO_ANSWER = "Choose Did it or Didn't."

export const ANSWER_CHOICES: readonly Choice<Answer>[] = [
  { value: 'did', label: 'Did it' },
  { value: 'didnt', label: "Didn't" },
]

export interface DayCheckInProps {
  /** The name of the event, under the heading. */
  readonly title: string
  /** The check-in the event already has, if any. */
  readonly saved: StoredCheckIn | null
  readonly nowMs: () => number
  /** Resolves once the check-in is safely queued on the phone. */
  readonly onSave: (request: SaveDayCheckIn) => Promise<void>
  readonly onBack: () => void
}

/** For an event without a plan. */
export function DayCheckIn({ title, saved, nowMs, onSave, onBack }: DayCheckInProps): ReactElement {
  const [initial] = useState({ answer: saved?.answer ?? null, note: saved?.note ?? '' })
  const [answer, setAnswer] = useState(initial.answer)
  const [note, setNote] = useState(initial.note)
  const [asked, setAsked] = useState(false)
  const { saving, failure, save } = useSaveOnce(onSave)
  const hasEntries = answer !== initial.answer || note !== initial.note
  const goBack = useGuardedBack({ hasEntries, saving, onBack })

  const submit = (): void => {
    const checkedInAt = new Date(nowMs()).toISOString()
    if (answer === null) {
      setAsked(true)
      announce(NO_ANSWER)
      return
    }
    save({ kind: 'day', answer, note: cleanText(note, MAX_NOTE_LENGTH) || null, checkedInAt })
  }

  return (
    <CheckInScreen
      heading="Check in"
      subtitle={title}
      onBack={goBack}
      footer={
        <>
          {failure === null ? null : <Problem text={failure} />}
          <Button
            size="large"
            label={saving ? 'Saving' : 'Save'}
            disabled={saving}
            onPress={submit}
          />
        </>
      }
    >
      <SectionTitle text={QUESTION} />
      <ChoiceRow
        label={QUESTION}
        choices={ANSWER_CHOICES}
        value={answer}
        large
        onChange={setAnswer}
      />
      {asked && answer === null ? <Problem text={NO_ANSWER} /> : null}
      <View className="pt-6">
        <TextField
          label="Note (optional)"
          value={note}
          maxLength={MAX_NOTE_LENGTH}
          multiline
          onChange={setNote}
        />
      </View>
    </CheckInScreen>
  )
}
