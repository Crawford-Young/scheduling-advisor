import type { ReactElement, ReactNode } from 'react'
import { Text, View } from 'react-native'
import { Button } from '@/components/Button'
import { useNotAtOnce } from '@/components/useNotAtOnce'
import type { EventForm } from './useEventForm'

export interface SaveRowProps {
  readonly form: EventForm
  /** It took the place of something that was just tapped. */
  readonly careful: boolean
  /** Before the button. */
  readonly children?: ReactNode
}

/** What stands in the way of saving, and the button for it. `useEventForm` says it aloud. */
export function SaveRow({ form, careful, children }: SaveRowProps): ReactElement {
  const { event, problems, failure, isBusy, save } = form
  const later = useNotAtOnce(save)
  const label = failure?.isUnknown ? 'Try again' : event === null ? 'Add event' : 'Save'
  const lines = failure === null ? problems : [failure.text, ...problems]

  return (
    <View className="gap-3">
      {lines.map((line) => (
        <Text key={line} className="font-sans text-[15px] text-destructive-text">
          {line}
        </Text>
      ))}
      <View className="flex-row flex-wrap gap-2.5">
        {children}
        <Button
          label={isBusy ? 'Saving' : label}
          size="large"
          busy={isBusy}
          className="grow basis-40"
          onPress={careful ? later : save}
        />
      </View>
    </View>
  )
}
