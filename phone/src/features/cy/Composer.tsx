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
  | 'status'
  | 'canSend'
  | 'draft'
  | 'isSending'
  | 'isAnswering'
  | 'isCardBusy'
  | 'problem'
  | 'setDraft'
  | 'send'
  | 'tryAgain'
>

/** Where a message is written. It keeps the text until Cy has it. */
export function Composer(props: ComposerProps): ReactElement {
  const { status, canSend, draft, isSending, isAnswering, isCardBusy, problem } = props
  const { setDraft, send, tryAgain } = props
  const { color } = useTheme()
  const blocked = isAnswering || isCardBusy || status !== 'ready' || draft.trim() === ''
  const said = 'font-sans text-[13px] leading-[18px] text-foreground'

  if (!canSend) {
    return (
      <View className="items-start gap-2 border-t border-border px-4 py-2.5">
        <Announced text="This chat goes on on the website." className={said} />
        <Button label="Open on the website" look="outline" onPress={openWebsite} />
      </View>
    )
  }
  return (
    <View className="gap-2 border-t border-border px-4 py-2.5">
      {problem === null ? null : (
        <View className="items-start gap-2">
          <Announced text={problem.text} className={said} />
          {problem.again ? (
            <Button label="Try again" look="outline" disabled={isCardBusy} onPress={tryAgain} />
          ) : null}
        </View>
      )}
      <View className="flex-row items-end gap-2">
        <TextInput
          accessibilityLabel="Message to Cy"
          accessibilityState={{ disabled: isSending }}
          value={draft}
          onChangeText={setDraft}
          editable={!isSending}
          multiline
          rows={1}
          maxLength={MAX_LENGTH}
          placeholder="Ask about your schedule..."
          placeholderTextColor={color('muted-foreground')}
          selectionColor={color('accent-text')}
          textAlignVertical="center"
          className={`shrink grow basis-0 rounded-lg border border-input px-3 py-2.5 font-sans text-[15px] text-foreground ${isSending ? 'opacity-60' : ''}`}
          style={{ minHeight: MIN_TOUCH_TARGET, maxHeight: MAX_HEIGHT }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Send"
          accessibilityState={{ disabled: blocked, busy: isSending }}
          disabled={blocked}
          onPress={send}
          className={`items-center justify-center rounded-lg bg-accent active:opacity-80 ${blocked ? 'opacity-60' : ''}`}
          style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
        >
          <Send size={ICON_SIZE} color={color('accent-foreground')} />
        </Pressable>
      </View>
    </View>
  )
}
