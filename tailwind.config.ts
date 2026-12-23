import { cyUIPreset } from '@crawfordyoung/ui/tailwind'
import type { Config } from 'tailwindcss'

const config: Config = {
  darkMode: 'class',
  content: ['./src/**/*.{ts,tsx}', './node_modules/@crawfordyoung/ui/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // The library's own colours, taken from its preset so a new token its
      // components use (0.57's event fills, dialog overlay, switch thumb) always
      // generates here. Only the colours: its type, radius and motion are not adopted.
      colors: {
        ...cyUIPreset.theme?.extend?.colors,
        // Day ratings 1-5 (cybond-specs#34), defined in globals.css.
        rating: {
          none: 'rgb(var(--rating-none) / <alpha-value>)',
          '1': 'rgb(var(--rating-1) / <alpha-value>)',
          '1-foreground': 'rgb(var(--rating-1-foreground) / <alpha-value>)',
          '2': 'rgb(var(--rating-2) / <alpha-value>)',
          '2-foreground': 'rgb(var(--rating-2-foreground) / <alpha-value>)',
          '3': 'rgb(var(--rating-3) / <alpha-value>)',
          '3-foreground': 'rgb(var(--rating-3-foreground) / <alpha-value>)',
          '4': 'rgb(var(--rating-4) / <alpha-value>)',
          '4-foreground': 'rgb(var(--rating-4-foreground) / <alpha-value>)',
          '5': 'rgb(var(--rating-5) / <alpha-value>)',
          '5-foreground': 'rgb(var(--rating-5-foreground) / <alpha-value>)',
        },
      },
    },
  },
  plugins: [],
}

export default config
