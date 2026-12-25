import type { Config } from 'tailwindcss'

const config: Config = {
  darkMode: 'class',
  content: ['./src/**/*.{ts,tsx}', './node_modules/@crawfordyoung/ui/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // Mirrors the library preset's colours: its components (TokenChip's
      // low/zero states) and this app's status text use the tone-as-text
      // shades (`text-success-text`), tuned to clear 4.5:1 in both themes.
      colors: {
        background: 'rgb(var(--background) / <alpha-value>)',
        foreground: 'rgb(var(--foreground) / <alpha-value>)',
        surface: {
          DEFAULT: 'rgb(var(--surface) / <alpha-value>)',
          raised: 'rgb(var(--surface-raised) / <alpha-value>)',
        },
        border: 'rgb(var(--border) / <alpha-value>)',
        input: 'rgb(var(--input) / <alpha-value>)',
        ring: 'rgb(var(--ring) / <alpha-value>)',
        muted: {
          DEFAULT: 'rgb(var(--muted) / <alpha-value>)',
          foreground: 'rgb(var(--muted-foreground) / <alpha-value>)',
        },
        accent: {
          DEFAULT: 'rgb(var(--accent) / <alpha-value>)',
          foreground: 'rgb(var(--accent-foreground) / <alpha-value>)',
          text: 'rgb(var(--accent-text) / <alpha-value>)',
          hover: 'rgb(var(--accent-hover) / <alpha-value>)',
          'hover-foreground': 'rgb(var(--accent-hover-foreground) / <alpha-value>)',
          subtle: 'rgb(var(--accent-subtle) / <alpha-value>)',
          'subtle-foreground': 'rgb(var(--accent-subtle-foreground) / <alpha-value>)',
          active: 'rgb(var(--accent-active) / <alpha-value>)',
          'active-foreground': 'rgb(var(--accent-active-foreground) / <alpha-value>)',
        },
        destructive: {
          DEFAULT: 'rgb(var(--destructive) / <alpha-value>)',
          foreground: 'rgb(var(--destructive-foreground) / <alpha-value>)',
          text: 'rgb(var(--destructive-text) / <alpha-value>)',
          hover: 'rgb(var(--destructive-hover) / <alpha-value>)',
        },
        success: {
          DEFAULT: 'rgb(var(--success) / <alpha-value>)',
          foreground: 'rgb(var(--success-foreground) / <alpha-value>)',
          text: 'rgb(var(--success-text) / <alpha-value>)',
        },
        warning: {
          DEFAULT: 'rgb(var(--warning) / <alpha-value>)',
          foreground: 'rgb(var(--warning-foreground) / <alpha-value>)',
          text: 'rgb(var(--warning-text) / <alpha-value>)',
        },
        info: {
          DEFAULT: 'rgb(var(--info) / <alpha-value>)',
          foreground: 'rgb(var(--info-foreground) / <alpha-value>)',
          text: 'rgb(var(--info-text) / <alpha-value>)',
        },
        // The library's chart series (StackedBarChart, DayTimeline).
        chart: {
          1: 'rgb(var(--chart-1) / <alpha-value>)',
          2: 'rgb(var(--chart-2) / <alpha-value>)',
          3: 'rgb(var(--chart-3) / <alpha-value>)',
          4: 'rgb(var(--chart-4) / <alpha-value>)',
          5: 'rgb(var(--chart-5) / <alpha-value>)',
          6: 'rgb(var(--chart-6) / <alpha-value>)',
        },
        // The library's event colours (calendar chips, swatches).
        event: {
          default: 'rgb(var(--event-default) / <alpha-value>)',
          blue: 'rgb(var(--event-blue) / <alpha-value>)',
          violet: 'rgb(var(--event-violet) / <alpha-value>)',
          green: 'rgb(var(--event-green) / <alpha-value>)',
          red: 'rgb(var(--event-red) / <alpha-value>)',
          amber: 'rgb(var(--event-amber) / <alpha-value>)',
          pink: 'rgb(var(--event-pink) / <alpha-value>)',
          cyan: 'rgb(var(--event-cyan) / <alpha-value>)',
          indigo: 'rgb(var(--event-indigo) / <alpha-value>)',
          teal: 'rgb(var(--event-teal) / <alpha-value>)',
          orange: 'rgb(var(--event-orange) / <alpha-value>)',
          rose: 'rgb(var(--event-rose) / <alpha-value>)',
          sky: 'rgb(var(--event-sky) / <alpha-value>)',
          fuchsia: 'rgb(var(--event-fuchsia) / <alpha-value>)',
          lime: 'rgb(var(--event-lime) / <alpha-value>)',
          foreground: 'rgb(var(--event-foreground) / <alpha-value>)',
        },
        // The library's dialog and sheet backdrop, and its switch thumb.
        overlay: 'rgb(var(--overlay) / <alpha-value>)',
        'switch-thumb': 'rgb(var(--switch-thumb) / <alpha-value>)',
        'item-hover': 'rgb(var(--item-hover) / <alpha-value>)',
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
        card: {
          DEFAULT: 'rgb(var(--surface) / <alpha-value>)',
          foreground: 'rgb(var(--foreground) / <alpha-value>)',
        },
        popover: {
          DEFAULT: 'rgb(var(--surface) / <alpha-value>)',
          foreground: 'rgb(var(--foreground) / <alpha-value>)',
        },
        primary: {
          DEFAULT: 'rgb(var(--accent) / <alpha-value>)',
          foreground: 'rgb(var(--accent-foreground) / <alpha-value>)',
        },
        secondary: {
          DEFAULT: 'rgb(var(--surface-raised) / <alpha-value>)',
          foreground: 'rgb(var(--foreground) / <alpha-value>)',
        },
      },
    },
  },
  plugins: [],
}

export default config
