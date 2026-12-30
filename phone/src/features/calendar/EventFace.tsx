import type { ReactElement } from 'react'
import { Text, useWindowDimensions, View } from 'react-native'
import { Pin } from 'lucide-react-native'
import type { DayPart } from '@/pure/calendar-parts'
import { eventColor } from '@/theme/event-colors'
import { fonts, rgb } from '@/theme/tokens'
import { faceLines, ON_EVENT } from './event-look'
import type { GridSizes } from './sizes'

const PIN_SIZE = 16
const PIN_ROOM = 20

export interface EventFaceProps {
  readonly part: DayPart
  readonly sizes: GridSizes
  readonly height: number
  /** The second line, drawn where the view has one and it fits. */
  readonly sub: string
}

/** What a block looks like. The control around it says what it is. */
export function EventFace({ part, sizes, height, sub }: EventFaceProps): ReactElement {
  const { fontScale } = useWindowDimensions()
  const { event, fromBefore, toAfter } = part
  const lines = faceLines(sizes, height, fontScale)
  const isLow = lines.title === 1 && !lines.sub
  const hasPin = event.fixed && sizes.sub !== null
  const textColor = rgb(ON_EVENT)
  // Square where the event goes on into the day before or after.
  const topRadius = fromBefore ? 0 : sizes.radius
  const bottomRadius = toAfter ? 0 : sizes.radius

  return (
    <View
      testID="event-face"
      className={`overflow-hidden ${isLow ? 'justify-center' : ''}`}
      style={{
        height,
        backgroundColor: eventColor(event.color),
        borderTopLeftRadius: topRadius,
        borderTopRightRadius: topRadius,
        borderBottomLeftRadius: bottomRadius,
        borderBottomRightRadius: bottomRadius,
        paddingVertical: isLow ? 0 : sizes.padY,
        paddingLeft: sizes.padX + (event.fixed ? sizes.edge : 0),
        paddingRight: hasPin ? PIN_ROOM + sizes.padX : sizes.padX,
      }}
    >
      {event.fixed ? (
        <View
          testID="event-edge"
          className="absolute bottom-0 left-0 top-0 bg-foreground"
          style={{ width: sizes.edge }}
        />
      ) : null}
      <Text
        numberOfLines={lines.title}
        ellipsizeMode={isLow ? 'clip' : 'tail'}
        maxFontSizeMultiplier={lines.titleScale}
        style={{
          ...sizes.title,
          color: textColor,
          fontFamily: fonts.sansSemibold,
          letterSpacing: sizes.letterSpacing,
        }}
      >
        {event.title}
      </Text>
      {lines.sub ? (
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={sizes.maxTextScale}
          style={{ ...sizes.sub, color: textColor, fontFamily: fonts.sans }}
        >
          {sub}
        </Text>
      ) : null}
      {hasPin ? (
        <View testID="event-pin" className="absolute right-1.5 top-1.5">
          <Pin size={PIN_SIZE} color={textColor} />
        </View>
      ) : null}
    </View>
  )
}
