import type { ReactElement } from 'react'
import { TextInput, View } from 'react-native'
import { Clock } from 'lucide-react-native'
import { Button } from '@/components/Button'
import { MAX_TITLE } from '@/pure/event-draft'
import { dayTimeText, lengthOfDraft, type Clock as FormClock } from '@/pure/event-form'
import { lengthText } from '@/pure/event-time'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { Chip } from './Chip'
import { MoveChoice } from './MoveChoice'
import { SaveRow } from './SaveRow'
import type { EventForm } from './useEventForm'
import type { WhenPart } from './WhenPanel'

export interface FormProps {
  readonly form: EventForm
  readonly clock: FormClock
  /** Something else was in its place before. */
  readonly isBack: boolean
  readonly onPickTime: (part: WhenPart) => void
}

export interface QuickSheetProps extends FormProps {
  readonly onMore: () => void
}

/** The least a new event needs. */
export function QuickSheet(props: QuickSheetProps): ReactElement {
  const { form, clock, isBack, onPickTime, onMore } = props
  const { draft, change } = form
  const { color } = useTheme()

  return (
    <View className="gap-3.5">
      <TextInput
        accessibilityLabel="Title"
        placeholder="Title"
        placeholderTextColor={color('muted-foreground')}
        value={draft.title}
        onChangeText={(title) => change((now) => ({ ...now, title }))}
        maxLength={MAX_TITLE}
        // The keyboard comes with a new form, not each time its time was picked.
        autoFocus={!isBack}
        selectionColor={color('accent-text')}
        className="border-b-2 border-accent-text px-0.5 py-2 font-sans text-xl text-foreground"
        style={{ minHeight: MIN_TOUCH_TARGET }}
      />
      <View className="flex-row flex-wrap gap-2">
        <Chip
          about="Starts"
          text={dayTimeText(draft.startAt, clock)}
          Icon={Clock}
          onPress={() => onPickTime('start')}
        />
        <Chip
          about="Length"
          text={lengthText(lengthOfDraft(draft, clock.timeZone))}
          opens
          onPress={() => onPickTime('length')}
        />
      </View>
      <MoveChoice fixed={draft.fixed} onChange={(fixed) => change((now) => ({ ...now, fixed }))} />
      <SaveRow form={form} careful={isBack}>
        <Button label="More" look="outline" size="large" onPress={onMore} />
      </SaveRow>
    </View>
  )
}
