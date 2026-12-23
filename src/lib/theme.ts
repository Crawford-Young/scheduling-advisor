export type ResolvedTheme = 'light' | 'dark'

/** The theme of someone who never chose one: `ThemeProvider`'s `defaultTheme`. */
export const DEFAULT_THEME: ResolvedTheme = 'dark'

/** Where next-themes keeps the choice (`light`, `dark` or `system`). */
export const THEME_STORAGE_KEY = 'theme'
