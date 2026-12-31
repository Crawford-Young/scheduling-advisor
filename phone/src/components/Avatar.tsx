import { useState, type ReactElement } from 'react'
import { Image, Text, View } from 'react-native'
import { UserRound } from 'lucide-react-native'
import { initialsOf } from '@/pure/friends'
import type { Friend } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'

const SIZES = {
  regular: { side: 44, icon: 22, text: 'text-[15px]' },
  large: { side: 72, icon: 34, text: 'text-2xl' },
} as const

export interface AvatarProps {
  readonly person: Pick<Friend, 'name' | 'username' | 'image'>
  readonly size?: keyof typeof SIZES
}

/**
 * Who it is, in a circle beside the name, which is what a screen reader says. The address of the
 * picture comes from outside: only https is loaded.
 */
export function Avatar({ person, size = 'regular' }: AvatarProps): ReactElement {
  const { color } = useTheme()
  const [broken, setBroken] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<string | null>(null)
  const { side, icon, text } = SIZES[size]
  const { image } = person
  const initials = initialsOf(person)
  const hasPicture = image !== null && /^https:\/\//i.test(image) && image !== broken

  return (
    <View
      aria-hidden
      importantForAccessibility="no-hide-descendants"
      className="items-center justify-center overflow-hidden rounded-full border border-border bg-surface-raised"
      style={{ width: side, height: side }}
    >
      {/* Gone behind a picture that is there: it may let them through. */}
      {hasPicture && image === loaded ? null : initials === '' ? (
        <View testID="avatar-nobody">
          <UserRound size={icon} color={color('muted-foreground')} />
        </View>
      ) : (
        // The circle does not grow with the text size, so what is in it does not either.
        <Text maxFontSizeMultiplier={1} className={`font-sans-semibold text-foreground ${text}`}>
          {initials}
        </Text>
      )}
      {hasPicture ? (
        <Image
          testID="avatar-picture"
          source={{ uri: image }}
          onLoad={() => setLoaded(image)}
          onError={() => setBroken(image)}
          className="absolute inset-0"
          style={{ width: side, height: side }}
        />
      ) : null}
    </View>
  )
}
