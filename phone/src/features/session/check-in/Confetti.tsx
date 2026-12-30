import type { ReactElement } from 'react'
import { View } from 'react-native'
import Animated, { useReducedMotion } from 'react-native-reanimated'
import { motion, radii, type ColorToken } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const PIECE = { width: 7, height: 14 }
const STAGGER_MS = 30
/** How far above its place a piece starts, in points. */
const DROP = 60

interface Piece {
  readonly left: `${number}%`
  readonly top: number
  readonly turn: number
  readonly color: ColorToken
}

const PIECES: readonly Piece[] = [
  { left: '10%', top: 104, turn: 38, color: 'info-text' },
  { left: '15%', top: 40, turn: -70, color: 'accent' },
  { left: '26%', top: 8, turn: -30, color: 'warning-text' },
  { left: '35%', top: 34, turn: 20, color: 'destructive-text' },
  { left: '62%', top: 4, turn: -10, color: 'info-text' },
  { left: '74%', top: 26, turn: 70, color: 'accent' },
  { left: '82%', top: 62, turn: -58, color: 'destructive-text' },
  { left: '88%', top: 118, turn: -74, color: 'warning-text' },
]

/** A few pieces of paper that fall into place once. Nothing with reduced motion. */
export function Confetti(): ReactElement | null {
  const { color } = useTheme()
  if (useReducedMotion()) return null

  return (
    <View testID="confetti" aria-hidden pointerEvents="none" className="absolute inset-0">
      {PIECES.map((piece, index) => (
        <Animated.View
          key={piece.left}
          style={{
            position: 'absolute',
            ...PIECE,
            left: piece.left,
            top: piece.top,
            borderRadius: radii.sm,
            backgroundColor: color(piece.color),
            transform: [{ translateY: 0 }, { rotate: `${piece.turn}deg` }],
            animationName: {
              from: { opacity: 0, transform: [{ translateY: -DROP }, { rotate: '0deg' }] },
            },
            animationDuration: motion.slower,
            animationDelay: index * STAGGER_MS,
            animationTimingFunction: 'ease-out',
            animationFillMode: 'backwards',
          }}
        />
      ))}
    </View>
  )
}
