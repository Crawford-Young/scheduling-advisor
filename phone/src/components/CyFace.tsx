import type { ReactElement } from 'react'
import { Image, View } from 'react-native'
import avatar from '../../assets/cy-avatar.png'

const FRAME_BORDER = 1
/** The picture sits a little low in its round frame. */
const DROP = 1 / 24

export interface CyFaceProps {
  readonly size: number
  /** For a screen reader, where nothing beside it says that this is Cy. */
  readonly label?: string
}

/** Cy's picture in its round frame. */
export function CyFace({ size, label }: CyFaceProps): ReactElement {
  const inner = size - 2 * FRAME_BORDER

  return (
    <View
      className="overflow-hidden rounded-full border-accent bg-surface"
      style={{ width: size, height: size, borderWidth: FRAME_BORDER }}
    >
      <Image
        source={avatar}
        accessible={label !== undefined}
        accessibilityLabel={label}
        style={{ width: inner, height: inner, transform: [{ translateY: size * DROP }] }}
      />
    </View>
  )
}
