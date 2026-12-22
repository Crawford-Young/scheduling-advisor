'use client'

import * as React from 'react'
import { useState, useTransition } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { setGoalShareLevel } from '@/server/actions/goals'
import type { GoalShareChoice } from '@/lib/schemas/goals'
import type { OwnerGoal } from '@/server/queries/goals'
import { noticeActionError } from '@/lib/action-error-notice'

const SAVE_ERROR = 'Could not save. Try again.'
const HEADING_ID = 'goal-sharing-heading'
const CONTROL_ID = 'goal-sharing-level'
const HELP_ID = 'goal-sharing-help'
/** Names every field Progress shows: the title is free text, so it is listed too. */
const HELP =
  "Progress shows your friends this goal's title, status, progress % and target date, nothing else."

const OPTIONS: readonly { readonly value: GoalShareChoice; readonly label: string }[] = [
  { value: 'private', label: 'Private' },
  { value: 'progress', label: 'Progress' },
]

interface GoalSharingProps {
  readonly goalId: string
  readonly shareLevel: OwnerGoal['shareLevel']
}

/** v1 shares progress only; any other stored level reads as what friends see: nothing. */
function choiceOf(level: string): GoalShareChoice {
  return level === 'progress' ? 'progress' : 'private'
}

/**
 * "Friends see" on the goal page (cybond-specs#39 slice 5): Private (the
 * default) or Progress, saved the moment it changes through
 * `setGoalShareLevel`, which binds the session user. A failed save puts the
 * old level back and says so in a re-announced alert.
 */
export function GoalSharing({ goalId, shareLevel }: GoalSharingProps): React.JSX.Element {
  const [level, setLevel] = useState<GoalShareChoice>(choiceOf(shareLevel))
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null)
  const attempt = React.useRef(0)
  const [, startSaving] = useTransition()

  function save(next: GoalShareChoice): void {
    const previous = level
    setLevel(next)
    attempt.current += 1
    const current = attempt.current
    setFailedAttempt(null)
    startSaving(async () => {
      let failed: boolean
      try {
        failed = 'error' in (await setGoalShareLevel({ id: goalId, shareLevel: next }))
      } catch (error) {
        noticeActionError(error)
        failed = true
      }
      if (failed) {
        setLevel(previous)
        setFailedAttempt(current)
      }
    })
  }

  return (
    <section aria-labelledby={HEADING_ID} className="bg-card space-y-2 rounded-lg border p-4">
      <h2 id={HEADING_ID} className="text-base font-semibold">
        Sharing
      </h2>
      <Row
        label="Friends see"
        htmlFor={CONTROL_ID}
        description={HELP}
        descriptionId={HELP_ID}
        trailing={
          <Select value={level} onValueChange={(value) => save(choiceOf(value))}>
            <SelectTrigger
              id={CONTROL_ID}
              aria-label="Friends see"
              aria-describedby={HELP_ID}
              className="h-11 w-36"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {failedAttempt !== null && (
        <p key={failedAttempt} role="alert" className="text-destructive-text text-xs">
          {SAVE_ERROR}
        </p>
      )}
    </section>
  )
}
