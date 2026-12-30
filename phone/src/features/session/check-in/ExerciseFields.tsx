import { useState, type ReactElement } from 'react'
import {
  Pressable,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from 'react-native'
import { checkInFieldGroup, type CheckInField, type ItemDraft } from '@/pure/check-in-draft'
import type { ItemStatus, PlanItem } from '@/pure/types'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { Problem } from './CheckInScreen'
import { ChoiceRow, type Choice } from './ChoiceRow'
import { boxRows, measureOf } from './measures'
import { MAX_NOTE_LENGTH, MAX_WEIGHT_LENGTH } from './requests'
import { TextField } from './TextField'

const BOX_WIDTH = 52
const DECIMAL_BOX_WIDTH = 72
/** No whole number the API takes is longer: a hold of 3600 seconds. */
const MAX_DIGITS = 4

export const STATUS_CHOICES: readonly Choice<ItemStatus>[] = [
  { value: 'done', label: 'Done' },
  { value: 'partial', label: 'Partly' },
  { value: 'skipped', label: 'Skipped' },
]

interface NumberBoxProps {
  readonly label: string
  readonly inputMode: CheckInField['inputMode']
  readonly value: string
  readonly onChange: (value: string) => void
}

function NumberBox({ label, inputMode, value, onChange }: NumberBoxProps): ReactElement {
  const { color } = useTheme()
  const scale = Math.max(1, useWindowDimensions().fontScale)
  const isDecimal = inputMode === 'decimal'

  return (
    <TextInput
      accessibilityLabel={label}
      keyboardType={isDecimal ? 'decimal-pad' : 'number-pad'}
      // The keyboard of some languages has a comma where the draft needs a point.
      onChangeText={(text) => onChange(isDecimal ? text.replace(',', '.') : text)}
      maxLength={isDecimal ? undefined : MAX_DIGITS}
      value={value}
      selectTextOnFocus
      selectionColor={color('accent-text')}
      className="rounded-md border border-input px-1 py-2 text-center font-mono text-[15px] text-foreground"
      style={{
        width: (isDecimal ? DECIMAL_BOX_WIDTH : BOX_WIDTH) * scale,
        minHeight: MIN_TOUCH_TARGET,
      }}
    />
  )
}

function AddButton({
  label,
  about,
  onPress,
}: {
  readonly label: string
  readonly about: string
  readonly onPress: () => void
}): ReactElement {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${about}`}
      onPress={onPress}
      className="justify-center active:opacity-60"
      style={{ minHeight: MIN_TOUCH_TARGET }}
    >
      <Text className="font-sans-medium text-sm text-accent-text">{label}</Text>
    </Pressable>
  )
}

export interface ExerciseFieldsProps {
  readonly item: PlanItem
  /** With the status that would be sent. */
  readonly draft: ItemDraft
  /** Whether this exercise has its own Done, Partly or Skipped. */
  readonly hasChoice: boolean
  readonly problem: string | undefined
  readonly onChange: (change: Partial<ItemDraft>) => void
  readonly onLayout: (event: LayoutChangeEvent) => void
}

/** One exercise: how it went, its numbers, and a weight and a note for who wants them. */
export function ExerciseFields({
  item,
  draft,
  hasChoice,
  problem,
  onChange,
  onLayout,
}: ExerciseFieldsProps): ReactElement {
  const { name, dose } = item
  const { fields, hasWeight } = checkInFieldGroup(dose)
  const [opened, setOpened] = useState<'weight' | 'note' | null>(null)
  // What starts with a text stays open when it is cleared.
  const [shown, setShown] = useState({ weight: draft.weight !== '', note: draft.note !== '' })
  const measure = measureOf(dose)
  const hasNumbers = draft.status !== 'skipped'
  const takesWeight = hasWeight && hasNumbers
  // A field on its own, like minutes, needs no name besides its measure.
  const spoken = (field: CheckInField): string =>
    fields.length === 1 && !hasWeight
      ? `${name}, ${measure}`
      : `${name}, ${field.label.toLowerCase()}, ${measure}`

  const open = (field: 'weight' | 'note'): void => {
    setOpened(field)
    setShown((current) => ({ ...current, [field]: true }))
  }

  return (
    <View
      testID={`exercise-${item.id}`}
      onLayout={onLayout}
      className="gap-2 border-b border-border py-3"
    >
      <View className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <Text className="min-w-[112px] shrink grow basis-0 font-sans text-[15px] text-foreground">
          {hasNumbers ? `${name}, ${measure}` : name}
        </Text>
        {hasNumbers ? (
          <View className="max-w-full gap-2">
            {boxRows(dose, fields.length).map(({ side, indexes }) => (
              <View key={side} className="flex-row flex-wrap items-center justify-end gap-1.5">
                {side === null ? null : (
                  <Text
                    aria-hidden
                    className="font-sans text-[13px] leading-[18px] text-muted-foreground"
                  >
                    {side}
                  </Text>
                )}
                {indexes.map((index) => (
                  <NumberBox
                    key={index}
                    label={spoken(fields[index]!)}
                    inputMode={fields[index]!.inputMode}
                    value={draft.values[index]!}
                    onChange={(value) =>
                      onChange({
                        values: draft.values.map((old, at) => (at === index ? value : old)),
                      })
                    }
                  />
                ))}
              </View>
            ))}
          </View>
        ) : null}
      </View>
      {hasChoice ? (
        <ChoiceRow
          label={name}
          about={name}
          choices={STATUS_CHOICES}
          value={draft.status}
          onChange={(status) => onChange({ status })}
        />
      ) : null}
      {problem === undefined ? null : <Problem text={problem} />}
      {takesWeight && shown.weight ? (
        <TextField
          label="Weight"
          about={name}
          value={draft.weight}
          maxLength={MAX_WEIGHT_LENGTH}
          autoFocus={opened === 'weight'}
          onChange={(weight) => onChange({ weight })}
        />
      ) : null}
      {shown.note ? (
        <TextField
          label="Note"
          about={name}
          value={draft.note}
          maxLength={MAX_NOTE_LENGTH}
          multiline
          autoFocus={opened === 'note'}
          onChange={(note) => onChange({ note })}
        />
      ) : null}
      {(takesWeight && !shown.weight) || !shown.note ? (
        <View className="flex-row flex-wrap gap-x-6">
          {shown.note ? null : (
            <AddButton label="Add note" about={name} onPress={() => open('note')} />
          )}
          {takesWeight && !shown.weight ? (
            <AddButton label="Add weight" about={name} onPress={() => open('weight')} />
          ) : null}
        </View>
      ) : null}
    </View>
  )
}
