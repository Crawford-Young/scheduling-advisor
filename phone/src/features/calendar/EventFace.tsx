import type { ReactElement } from 'react'
import { Text, useWindowDimensions, View } from 'react-native'
import { Pin } from 'lucide-react-native'
import type { DayPart } from '@/pure/calendar-parts'
import { fonts, rgb } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { edgeOn, faceLines, fillOf, textOn } from './event-look'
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
  const { scheme } = useTheme()
  const { event, fromBefore, toAfter } = part
  const lines = faceLines(sizes, height, fontScale)
  const isLow = lines.title === 1 && !lines.sub
  const hasPin = event.fixed && sizes.sub !== null
  const fill = fillOf(event, scheme)
  const textColor = rgb(textOn(fill))
  // Square where the event goes on into the day before or after.
  const topRadius = fromBefore ? 0 : sizes.radius
  const bottomRadius = toAfter ? 0 : sizes.radius

  return (
    <View
      testID="event-face"
      className={`overflow-hidden ${isLow ? 'justify-center' : ''}`}
      style={{
        height,
        backgroundColor: fill,
        borderTopLeftRadius: topRadius,
        borderTopRightRadius: topRadius,
        borderBottomLeftRadius: bottomRadius,
        borderBottomRightRadius: bottomRadius,
        paddingVertical: isLow ? 0 : sizes.padY,
        paddingLeft: sizes.padX + (event.fixed ? sizes.edge : 0),
        paddingRight: sizes.tight ? 0 : sizes.padX + (hasPin ? PIN_ROOM : 0),
      }}
    >
      {event.fixed ? (
        <View
          testID="event-edge"
          className="absolute bottom-0 left-0 top-0"
          style={{ width: sizes.edge, backgroundColor: edgeOn(fill, scheme) }}
        />
      ) : null}
      <Text
        numberOfLines={lines.title}
        ellipsizeMode={isLow || sizes.tight ? 'clip' : 'tail'}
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
