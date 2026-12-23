'use client'

import * as React from 'react'
import { useTheme } from 'next-themes'
import { Monitor, Moon, Sun, type LucideIcon } from 'lucide-react'
import { ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { useIsClient } from '@/hooks/use-is-client'

interface ThemeOption {
  readonly value: string
  readonly label: string
  readonly icon: LucideIcon
}

const THEMES: readonly ThemeOption[] = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'light', label: 'Light', icon: Sun },
]

/**
 * The app's theme as one settings row (cybond-specs#56), on Settings and Me.
 * next-themes keeps the pick in this browser, so it applies at once and never
 * joins Settings' one Save.
 */
export function ThemeRow(): React.JSX.Element {
  const { theme, setTheme } = useTheme()
  // The stored theme exists only in the browser: checking one earlier would not hydrate.
  const isClient = useIsClient()

  return (
    <Row
      label="Theme"
      trailing={
        <ToggleGroup
          type="single"
          role="radiogroup"
          aria-label="Theme"
          variant="outline"
          size="lg"
          value={isClient ? (theme ?? '') : ''}
          onValueChange={(next) => {
            // Pressing the checked option sends '': a theme is always chosen.
            if (next !== '') setTheme(next)
          }}
        >
          {THEMES.map(({ value, label, icon: Icon }) => (
            <ToggleGroupItem key={value} value={value} className="min-h-11 gap-1.5 px-2.5">
              <Icon aria-hidden="true" className="size-4" />
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      }
    />
  )
}
