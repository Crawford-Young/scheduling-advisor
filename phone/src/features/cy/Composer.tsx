import type { ReactElement } from 'react'
import { Pressable, TextInput, View } from 'react-native'
import { Send } from 'lucide-react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import type { Cy } from '@/data/useCy'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { openWebsite } from './open-outside'

/** What the server takes. */
const MAX_LENGTH = 50_000
const MAX_HEIGHT = 132
const ICON_SIZE = 20

type ComposerProps = Pick<
  Cy,
  'status' | 'canSend' | 'draft' | 'isAnswering' | 'isCardBusy' | 'setDraft' | 'send'
>

/** Where a message is written. Once it is sent off, the conversation has it. */
export function Composer(props: ComposerProps): ReactElement {
  const { status, canSend, draft, isAnswering, isCardBusy, setDraft, send } = props
  const { color } = useTheme()
  const blocked = isAnswering || isCardBusy || status !== 'ready' || draft.trim() === ''

  if (!canSend) {
    return (
      <View className="items-start gap-2 border-t border-border px-4 py-2.5">
        <Announced
          text="This chat goes on on the website."
          className="font-sans text-[13px] leading-[18px] text-foreground"
        />
        <Button label="Open on the website" look="outline" onPress={openWebsite} />
      </View>
    )
  }
  return (
    <View className="flex-row items-end gap-2 border-t border-border px-4 py-2.5">
      <TextInput
        accessibilityLabel="Message to Cy"
        value={draft}
        onChangeText={setDraft}
        multiline
        rows={1}
        maxLength={MAX_LENGTH}
        placeholder="Ask about your schedule..."
        placeholderTextColor={color('muted-foreground')}
        selectionColor={color('accent-text')}
        textAlignVertical="center"
        className="shrink grow basis-0 rounded-lg border border-input px-3 py-2.5 font-sans text-[15px] text-foreground"
        style={{ minHeight: MIN_TOUCH_TARGET, maxHeight: MAX_HEIGHT }}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Send"
        accessibilityState={{ disabled: blocked, busy: isAnswering }}
        disabled={blocked}
        onPress={send}
        className={`items-center justify-center rounded-lg bg-accent active:opacity-80 ${blocked ? 'opacity-60' : ''}`}
        style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
      >
        <Send size={ICON_SIZE} color={color('accent-foreground')} />
      </Pressable>
    </View>
  )
}
