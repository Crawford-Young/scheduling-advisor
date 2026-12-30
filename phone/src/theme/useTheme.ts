import { useColorScheme } from 'react-native'
import { colors, rgb, type ColorScheme, type ColorToken } from './tokens'

export interface Theme {
  readonly scheme: ColorScheme
  readonly color: (token: ColorToken) => string
}

/** The system's theme, light when it names none, as the class names do. */
export function useTheme(): Theme {
  const scheme: ColorScheme = useColorScheme() === 'dark' ? 'dark' : 'light'
  return { scheme, color: (token) => rgb(colors[scheme][token]) }
}
