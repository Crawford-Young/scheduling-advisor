import { Fragment, useEffect, useRef, type ReactElement, type ReactNode } from 'react'
import {
  AccessibilityInfo,
  ScrollView,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type RefreshControlProps,
  type ScrollViewInstance,
} from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { CyFace } from '@/components/CyFace'
import type { CardState, Cy } from '@/data/useCy'
import type { Piece, Row } from '@/pure/chat-turns'
import type { ChatCard } from '@/pure/chat-types'
import { tailText } from '@/pure/cy-text'
import { richLines } from '@/pure/rich-text'
import { CardView } from './CardView'
import { openOutside } from './open-outside'

const FACE_SIZE = 28
/** Closer to the end than this, a person is reading along. */
const NEAR_END = 80
const AGAIN = {
  looking: 'Look again',
  unanswered: 'Try again',
  cut_off: 'Try again',
  failed: 'Try again',
}

function RichText({ text }: { readonly text: string }): ReactElement {
  return (
    <Text selectable className="font-sans text-sm text-foreground">
      {richLines(text).map((spans, at) => (
        <Text key={at}>
          {at === 0 ? '' : '\n'}
          {spans.map(({ text: words, bold, url }, index) => (
            <Text
              key={index}
              {...(url === undefined
                ? {}
                : { accessibilityRole: 'link' as const, onPress: () => openOutside(url) })}
              className={bold ? 'font-sans-semibold' : url ? 'text-accent-text underline' : ''}
            >
              {words}
            </Text>
          ))}
        </Text>
      ))}
    </Text>
  )
}

type CardProps = Pick<Cy, 'cards' | 'isAnswering' | 'confirm' | 'decline'>

function PieceView({ piece, ...props }: CardProps & { readonly piece: Piece }): ReactElement {
  if (piece.kind === 'text') {
    return (
      <View className="flex-row gap-2">
        <CyFace size={FACE_SIZE} label="Cy" />
        <View className="mr-5 shrink rounded-lg bg-surface-raised p-3">
          <RichText text={piece.text} />
        </View>
      </View>
    )
  }
  if (piece.kind === 'line') {
    return (
      <Text className="ml-9 font-sans text-[13px] leading-[18px] text-muted-foreground">
        {piece.said}: {piece.text}
      </Text>
    )
  }
  const { cards, isAnswering, confirm, decline } = props
  const card: ChatCard = piece.card
  const state: CardState | undefined = cards[card.id]
  return (
    <CardView
      card={card}
      state={state}
      isLocked={isAnswering}
      onConfirm={() => confirm(card)}
      onDecline={() => decline(card)}
    />
  )
}

/** Tells a screen reader the reply once it is whole, and not word by word. */
function useSpokenReply(rows: readonly Row[], isAnswering: boolean): void {
  const wasAnswering = useRef(false)
  const last = rows.at(-1)
  const reply =
    last === undefined || 'text' in last
      ? ''
      : last.pieces
          .map((piece) => (piece.kind === 'card' ? piece.card.title : piece.text))
          .join('\n')
  useEffect(() => {
    if (wasAnswering.current && !isAnswering && reply !== '') {
      const words = richLines(reply).map((spans) => spans.map(({ text }) => text).join(''))
      AccessibilityInfo.announceForAccessibility(`Cy: ${words.join('\n')}`)
    }
    wasAnswering.current = isAnswering
  }, [isAnswering, reply])
}

export interface ConversationProps
  extends
    CardProps,
    Pick<Cy, 'rows' | 'tail' | 'isOver' | 'isCardBusy' | 'tryAgain' | 'lookAgain'> {
  readonly refreshControl: ReactElement<RefreshControlProps>
  /** In place of the messages while there are none. */
  readonly children: ReactNode
}

/** The newest message is at the bottom, and in view as long as nobody scrolled up. */
export function Conversation(props: ConversationProps): ReactElement {
  const { rows, tail, isOver, isCardBusy, tryAgain, lookAgain, refreshControl, children } = props
  const scroll = useRef<ScrollViewInstance>(null)
  const isNearEnd = useRef(true)
  const own = rows.findLast((row) => 'text' in row)?.id
  useSpokenReply(rows, props.isAnswering)

  const follow = (): void => {
    if (isNearEnd.current) scroll.current?.scrollToEnd({ animated: false })
  }
  useEffect(() => {
    // The person wrote something, so that is what they want to see.
    isNearEnd.current = true
    scroll.current?.scrollToEnd({ animated: false })
  }, [own])
  const onScroll = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent
    isNearEnd.current = contentSize.height - layoutMeasurement.height - contentOffset.y < NEAR_END
  }
  const canAsk = tail !== null && (tail.how === 'looking' ? isOver : tail.again !== undefined)

  return (
    <ScrollView
      ref={scroll}
      testID="cy-scroll"
      className="flex-1"
      contentContainerClassName="grow gap-3.5 px-4 py-3.5"
      keyboardShouldPersistTaps="handled"
      scrollEventThrottle={16}
      onScroll={onScroll}
      onContentSizeChange={follow}
      onLayout={follow}
      refreshControl={refreshControl}
    >
      {rows.length === 0 ? children : null}
      {rows.map((row) => (
        <Fragment key={row.id}>
          {'text' in row ? (
            <View className="ml-14 self-end rounded-lg bg-accent-subtle p-3">
              <Text
                selectable
                accessibilityLabel={`You: ${row.text}`}
                className="font-sans text-sm text-accent-subtle-foreground"
              >
                {row.text}
              </Text>
            </View>
          ) : (
            <View className="gap-2.5">
              {row.pieces.map((piece, at) => (
                <PieceView key={at} piece={piece} {...props} />
              ))}
            </View>
          )}
          {row.how === undefined ? null : (
            <Text className="ml-9 font-sans text-[13px] leading-[18px] text-muted-foreground">
              {tailText(row.how, false)}
            </Text>
          )}
        </Fragment>
      ))}
      {tail === null ? null : (
        <View className="ml-9 items-start gap-2">
          <Announced
            text={tailText(tail.how, isOver)}
            className="font-sans text-[13px] leading-[18px] text-muted-foreground"
          />
          {canAsk ? (
            <Button
              label={AGAIN[tail.how as keyof typeof AGAIN]}
              look="outline"
              disabled={isCardBusy && tail.how !== 'looking'}
              onPress={tail.how === 'looking' ? lookAgain : tryAgain}
            />
          ) : null}
        </View>
      )}
    </ScrollView>
  )
}
