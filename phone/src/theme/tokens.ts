// The one source of the app's colours, radii, motion steps and fonts. tailwind.config.ts turns the
// colours into CSS variables for class names; code that needs a raw value reads them through
// useTheme. Colours are RGB triplets so class names can add an alpha.

const light = {
  background: '255 255 255',
  surface: '250 250 250',
  'surface-raised': '244 244 245',
  border: '228 228 231',
  input: '143 143 145',
  foreground: '9 9 11',
  'muted-foreground': '109 109 118',
  accent: '16 185 129',
  'accent-foreground': '0 0 0',
  'accent-text': '4 120 87',
  'accent-subtle': '209 250 229',
  'accent-subtle-foreground': '6 78 59',
  ring: '5 150 105',
  destructive: '220 38 38',
  'destructive-text': '185 28 28',
  'success-text': '20 116 55',
  'warning-text': '168 74 8',
  'info-text': '3 105 161',
} as const

export type ColorToken = keyof typeof light
export type ColorScheme = 'light' | 'dark'

const dark: Readonly<Record<ColorToken, string>> = {
  background: '9 9 11',
  surface: '24 24 27',
  'surface-raised': '39 39 42',
  border: '39 39 42',
  input: '105 105 113',
  foreground: '250 250 250',
  'muted-foreground': '161 161 170',
  accent: '16 185 129',
  'accent-foreground': '0 0 0',
  'accent-text': '16 185 129',
  'accent-subtle': '2 44 34',
  'accent-subtle-foreground': '110 231 183',
  ring: '16 185 129',
  destructive: '220 38 38',
  'destructive-text': '248 113 113',
  'success-text': '34 197 94',
  'warning-text': '245 158 11',
  'info-text': '14 165 233',
}

export const colors: Readonly<Record<ColorScheme, Readonly<Record<ColorToken, string>>>> = {
  light,
  dark,
}

/** Corner radii in points. */
export const radii = { sm: 4, md: 8, lg: 12, xl: 16 } as const

/** Motion durations in milliseconds. */
export const motion = { instant: 100, fast: 150, base: 250, slow: 400, slower: 600 } as const

/** The smallest side of anything a finger presses, in points. */
export const MIN_TOUCH_TARGET = 44

/** Font family names, one per weight: React Native picks a face by family, not by weight. */
export const fonts = {
  sans: 'Geist_400Regular',
  sansMedium: 'Geist_500Medium',
  sansSemibold: 'Geist_600SemiBold',
  sansBold: 'Geist_700Bold',
  mono: 'GeistMono_500Medium',
} as const

export function rgb(triplet: string): string {
  return `rgb(${triplet.split(' ').join(', ')})`
}
