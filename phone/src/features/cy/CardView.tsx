import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Check, Trash2, X } from 'lucide-react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import type { CardState } from '@/data/useCy'
import type { ChatCard } from '@/pure/chat-types'
import {
  badgeOf,
  busyText,
  cardProblem,
  confirmLabel,
  headOf,
  outcomeText,
  type Problem,
} from '@/pure/cy-text'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { openWebsite } from './open-outside'

const ICON_SIZE = 20
const SQUARE = { width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }

interface CardButtonProps {
  readonly label: string
  readonly Icon: typeof Check
  readonly look: 'plain' | 'solid' | 'danger'
  readonly disabled: boolean
  readonly busy: boolean
  readonly onPress: () => void
}

const LOOKS = {
  plain: { box: '', icon: 'foreground' },
  solid: { box: 'bg-accent', icon: 'accent-foreground' },
  danger: { box: 'border border-destructive-text', icon: 'destructive-text' },
} as const

function CardButton({ label, Icon, look, disabled, busy, onPress }: CardButtonProps): ReactElement {
  const { color } = useTheme()
  const { box, icon } = LOOKS[look]
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      // The one that runs stays bright, next to the other one.
      className={`items-center justify-center rounded-lg active:opacity-80 ${box} ${disabled && !busy ? 'opacity-60' : ''}`}
      style={SQUARE}
    >
      <Icon size={ICON_SIZE} color={color(icon)} />
    </Pressable>
  )
}

export interface CardViewProps {
  readonly card: ChatCard
  /** Undefined until it was answered. */
  readonly state: CardState | undefined
  /** A reply is being written. */
  readonly isLocked: boolean
  readonly onConfirm: () => void
  readonly onDecline: () => void
}

/** Why the last tap changed nothing, and whether the same one can still help. */
function whyNot(card: ChatCard, { outcome, failure }: CardState): Problem | null {
  if (failure !== null) return cardProblem(failure)
  if (outcome === null || outcome === 'done' || outcome === 'skipped') return null
  return { text: outcomeText(outcome, card), again: outcome === 'failed' }
}

/** What Cy proposes. Nothing happens before the check is tapped. */
export function CardView({
  card,
  state,
  isLocked,
  onConfirm,
  onDecline,
}: CardViewProps): ReactElement {
  const { kind, action, title, before, lines, notes } = card
  const head = headOf(card)
  const deletes = action === 'delete'
  const problem = state === undefined ? null : whyNot(card, state)
  const busy = state?.busy ?? false
  const badge =
    state?.outcome === 'done' ? badgeOf(card) : state?.outcome === 'skipped' ? 'Skipped' : null
  const asks = kind !== 'other' && badge === null && problem === null
  const disabled = isLocked || busy

  return (
    <View className="ml-9 gap-2.5 rounded-xl border border-border bg-surface py-3 pl-3.5 pr-1.5">
      <View className="flex-row flex-wrap items-center justify-end gap-1.5">
        <View className="min-w-[110px] grow basis-0 gap-0.5">
          {head === null ? null : (
            <Text
              className={`font-sans-medium text-xs ${deletes ? 'text-destructive-text' : 'text-muted-foreground'}`}
            >
              {head}
            </Text>
          )}
          <Text className="font-sans-semibold text-[15px] leading-5 text-foreground">{title}</Text>
          {before.map((line, at) => (
            <Text key={at} className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {line}
            </Text>
          ))}
          {lines.map((line, at) => (
            <Text key={at} className="font-sans-medium text-sm text-foreground">
              {line}
            </Text>
          ))}
        </View>
        {asks ? (
          <View className="flex-row gap-1.5">
            <CardButton
              label={`Skip, ${title}`}
              Icon={X}
              look="plain"
              disabled={disabled}
              busy={busy && state?.how === 'decline'}
              onPress={onDecline}
            />
            <CardButton
              label={`${confirmLabel(card)}, ${title}`}
              Icon={deletes ? Trash2 : Check}
              look={deletes ? 'danger' : 'solid'}
              disabled={disabled}
              busy={busy && state?.how === 'confirm'}
              onPress={onConfirm}
            />
          </View>
        ) : null}
        {badge === null ? null : (
          <View className="mr-2 rounded-full bg-accent-subtle px-2.5 py-0.5">
            <Announced
              text={badge}
              className="font-sans-medium text-[13px] leading-5 text-accent-subtle-foreground"
            />
          </View>
        )}
      </View>
      {notes.map((note, at) => (
        <Text key={at} className="font-sans text-[13px] leading-[18px] text-muted-foreground">
          {note}
        </Text>
      ))}
      {state?.busy ? (
        <Announced
          text={busyText(card, state.how)}
          className="font-sans text-[13px] leading-[18px] text-foreground"
        />
      ) : null}
      {problem === null ? null : (
        <Announced
          text={problem.text}
          className="font-sans text-[13px] leading-[18px] text-foreground"
        />
      )}
      {state !== undefined && problem?.again ? (
        <Button
          label="Try again"
          about={title}
          look="outline"
          disabled={isLocked}
          className="self-start"
          onPress={state.how === 'confirm' ? onConfirm : onDecline}
        />
      ) : null}
      {kind === 'other' || problem?.onWebsite ? (
        <Button
          label="Open on the website"
          look="outline"
          className="self-start"
          onPress={openWebsite}
        />
      ) : null}
    </View>
  )
}
