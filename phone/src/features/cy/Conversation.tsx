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
import type { Piece, Row, Tail } from '@/pure/chat-turns'
import type { ChatCard } from '@/pure/chat-types'
import { askProblem, tailText, unsentText } from '@/pure/cy-text'
import { richLines } from '@/pure/rich-text'
import { CardView } from './CardView'
import { openOutside } from './open-outside'

const FACE_SIZE = 28
/** Closer to the end than this, a person is reading along. */
const NEAR_END = 80
const SAID = 'font-sans text-[13px] leading-[18px]'
/** Of a message, to tell its buttons from those of another one. */
const NAME_LENGTH = 40
const AGAIN = {
  looking: 'Look again',
  unanswered: 'Ask again',
  cut_off: 'Ask again',
  failed: 'Ask again',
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

const isUnsent = (row: Row): boolean => 'text' in row && row.unsent !== undefined

/** Tells a screen reader the reply once it is whole, and not word by word. */
function useSpokenReply(rows: readonly Row[], isAnswering: boolean): void {
  const wasAnswering = useRef(false)
  const last = rows.findLast((row) => !isUnsent(row))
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

type UnsentProps = Pick<Cy, 'retry' | 'remove'> & {
  readonly row: Extract<Row, { readonly text: string }>
  readonly isLocked: boolean
}

/** What became of a message the server doesn't have, and what can be done. */
function UnsentLine({ row, isLocked, retry, remove }: UnsentProps): ReactElement | null {
  const { id, text, unsent } = row
  if (unsent === undefined) return null
  const about = text.length > NAME_LENGTH ? `${text.slice(0, NAME_LENGTH).trimEnd()}...` : text
  return (
    <View className="ml-14 items-end gap-2 self-end">
      <Announced
        text={unsentText(unsent)}
        className={`${SAID} text-right ${unsent.state === 'sending' ? 'text-muted-foreground' : 'text-foreground'}`}
      />
      {unsent.state === 'sending' ? null : (
        <View className="flex-row flex-wrap justify-end gap-2">
          <Button
            label="Try again"
            about={about}
            look="outline"
            disabled={isLocked}
            onPress={() => retry(id)}
          />
          <Button label="Delete" about={about} look="outline" onPress={() => remove(id)} />
        </View>
      )}
    </View>
  )
}

type TailProps = Pick<Cy, 'isOver' | 'isCardBusy' | 'isAnswering' | 'askAgain' | 'lookAgain'> & {
  readonly tail: Tail
}

/** How the reply stands to the last message the server has. */
function TailLine({ tail, ...props }: TailProps): ReactElement {
  const { isOver, isCardBusy, isAnswering, askAgain, lookAgain } = props
  const isLooking = tail.how === 'looking'
  const canAsk = tail.again !== undefined && (tail.why === undefined || askProblem(tail.why).again)
  return (
    <View className="ml-9 items-start gap-2">
      <Announced text={tailText(tail, isOver)} className={`${SAID} text-muted-foreground`} />
      {(isLooking ? isOver : canAsk) ? (
        <Button
          label={AGAIN[tail.how as keyof typeof AGAIN]}
          look="outline"
          disabled={!isLooking && (isCardBusy || isAnswering)}
          onPress={isLooking ? lookAgain : askAgain}
        />
      ) : null}
    </View>
  )
}

export interface ConversationProps
  extends
    CardProps,
    Pick<Cy, 'rows' | 'tail' | 'isOver' | 'isCardBusy' | 'askAgain' | 'lookAgain'>,
    Pick<Cy, 'retry' | 'remove'> {
  readonly refreshControl: ReactElement<RefreshControlProps>
  /** In place of the messages while there are none. */
  readonly children: ReactNode
}

/** The newest message is at the bottom, and in view as long as nobody scrolled up. */
export function Conversation(props: ConversationProps): ReactElement {
  const { rows, tail, isAnswering, isCardBusy, retry, remove, refreshControl, children } = props
  const scroll = useRef<ScrollViewInstance>(null)
  const isNearEnd = useRef(true)
  const own = rows.findLast((row) => 'text' in row)?.id
  useSpokenReply(rows, isAnswering)
  // Below what the server has, also with messages after it that were not sent.
  const tailAt = rows.findLastIndex((row) => !isUnsent(row))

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
      {rows.map((row, at) => (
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
              {row.pieces.map((piece, index) => (
                <PieceView key={index} piece={piece} {...props} />
              ))}
            </View>
          )}
          {'text' in row ? (
            <UnsentLine row={row} isLocked={isAnswering || isCardBusy} {...{ retry, remove }} />
          ) : null}
          {at === tailAt && tail !== null ? <TailLine {...props} tail={tail} /> : null}
        </Fragment>
      ))}
    </ScrollView>
  )
}
