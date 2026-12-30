import type { ReactElement } from 'react'
import { Image, Text, View } from 'react-native'
import avatar from '../../../assets/cy-avatar.png'

const FRAME_SIZE = 48
const FRAME_BORDER = 1
/** The picture sits a little low in its round frame. */
const PICTURE = {
  width: FRAME_SIZE - 2 * FRAME_BORDER,
  height: FRAME_SIZE - 2 * FRAME_BORDER,
  transform: [{ translateY: 2 }],
}

export interface CyLineProps {
  readonly line: string
}

/** One sentence or two about the day, beside Cy's picture. */
export function CyLine({ line }: CyLineProps): ReactElement {
  return (
    <View className="flex-row items-center gap-2.5 px-4 pt-0.5">
      <View
        className="overflow-hidden rounded-full border-accent bg-surface"
        style={{ width: FRAME_SIZE, height: FRAME_SIZE, borderWidth: FRAME_BORDER }}
      >
        <Image source={avatar} accessible={false} style={PICTURE} />
      </View>
      <View className="shrink rounded-lg bg-surface-raised px-3 py-2.5">
        <Text className="font-sans text-sm text-foreground">{line}</Text>
      </View>
    </View>
  )
}
