import type { ReactElement } from 'react'
import { Text, TextInput, View } from 'react-native'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const NOTE_HEIGHT = 64

export interface TextFieldProps {
  readonly label: string
  /** What the field is about, read after its label where several share one. */
  readonly about?: string
  readonly value: string
  readonly maxLength: number
  readonly multiline?: boolean
  /** For a field the person just asked for. */
  readonly autoFocus?: boolean
  readonly onChange: (value: string) => void
}

export function TextField({
  label,
  about,
  value,
  maxLength,
  multiline = false,
  autoFocus = false,
  onChange,
}: TextFieldProps): ReactElement {
  const { color } = useTheme()

  return (
    <View className="gap-1.5">
      {/* The field carries the same words, so they are read once. */}
      <Text aria-hidden className="font-sans-medium text-[13px] leading-[18px] text-foreground">
        {label}
      </Text>
      <TextInput
        accessibilityLabel={about === undefined ? label : `${label}, ${about}`}
        value={value}
        onChangeText={onChange}
        maxLength={maxLength}
        multiline={multiline}
        autoFocus={autoFocus}
        selectionColor={color('accent-text')}
        textAlignVertical={multiline ? 'top' : 'center'}
        className="rounded-lg border border-input px-3 py-2.5 font-sans text-[15px] text-foreground"
        style={{ minHeight: multiline ? NOTE_HEIGHT : MIN_TOUCH_TARGET }}
      />
    </View>
  )
}
