'use client'

import * as React from 'react'
import { useState, useSyncExternalStore } from 'react'
import { Card, CardContent, CardDescription, CardHeader, Label, Switch } from '@/lib/ui'
import { CARD_TITLE_CLASS } from '@/lib/card-heading'
import {
  getIntroServerSnapshot,
  getIntroSnapshot,
  setIntroEnabled,
  subscribeIntro,
} from '@/lib/intro-preference'

const SWITCH_ID = 'show-intro'
const HELP_ID = 'show-intro-help'

/**
 * Browser-local display choices (#128). The intro switch reads and writes
 * localStorage, so it applies at once, with no Save button, and covers this
 * browser only. Read through `useSyncExternalStore`, never a `useState`
 * initializer, so the server render and hydration agree.
 */
export function AppearanceSection(): React.JSX.Element {
  const intro = useSyncExternalStore(subscribeIntro, getIntroSnapshot, getIntroServerSnapshot)
  const [saveFailed, setSaveFailed] = useState(false)
  const unavailable = intro === 'unavailable'

  return (
    <Card>
      <CardHeader>
        <h2 className={CARD_TITLE_CLASS}>Appearance</h2>
        <CardDescription>Saved in this browser only.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-3">
          <Switch
            id={SWITCH_ID}
            aria-label="Show intro animation"
            aria-describedby={HELP_ID}
            checked={intro === 'on'}
            disabled={unavailable}
            onCheckedChange={(checked) => setSaveFailed(!setIntroEnabled(checked))}
          />
          <div className="space-y-0.5">
            <Label htmlFor={SWITCH_ID}>Show intro animation</Label>
            <p id={HELP_ID} className="text-muted-foreground text-xs">
              {unavailable
                ? 'Your browser is blocking site storage, so this cannot be saved.'
                : 'Plays once the next time you open Cybond, then turns itself off. Never plays when your device asks for reduced motion.'}
            </p>
          </div>
        </div>
        {saveFailed && (
          <p role="alert" className="text-xs text-[rgb(var(--destructive-text))]">
            Could not save this choice in your browser.
          </p>
        )}
      </CardContent>
    </Card>
  )
}
