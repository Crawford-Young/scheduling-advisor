import type { Config } from 'tailwindcss'
import plugin from 'tailwindcss/plugin'
import { colors, fonts, motion, radii, type ColorScheme, type ColorToken } from './src/theme/tokens'

const tokens = Object.keys(colors.light) as ColorToken[]

function variables(scheme: ColorScheme): Record<string, string> {
  return Object.fromEntries(tokens.map((token) => [`--color-${token}`, colors[scheme][token]]))
}

function inUnit(values: Record<string, number>, unit: string): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([name, v]) => [name, `${v}${unit}`]))
}

// nativewind/preset's types are not a module, so it cannot be imported.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nativewind = require('nativewind/preset') as Partial<Config>

const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  presets: [nativewind],
  theme: {
    // Only the app's own colours: a class from the default palette does not exist.
    colors: Object.fromEntries(
      tokens.map((token) => [token, `rgb(var(--color-${token}) / <alpha-value>)`]),
    ),
    extend: {
      borderRadius: inUnit(radii, 'px'),
      transitionDuration: inUnit(motion, 'ms'),
      fontFamily: {
        sans: [fonts.sans],
        'sans-medium': [fonts.sansMedium],
        'sans-semibold': [fonts.sansSemibold],
        'sans-bold': [fonts.sansBold],
        mono: [fonts.mono],
      },
    },
  },
  plugins: [
    plugin((api) => {
      // Light has to be the plain one: NativeWind reads a plain `:root` as the light theme, and
      // with a light media query instead the phone would have no dark colours at all.
      api.addBase({
        ':root': variables('light'),
        '@media (prefers-color-scheme: dark)': { ':root': variables('dark') },
      })
    }),
  ],
}

export default config
