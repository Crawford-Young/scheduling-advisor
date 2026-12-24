'use client'

import * as React from 'react'
import { useState, useTransition } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { setSharingDefaults } from '@/server/actions/calendar-prefs'
import { visibilitySchema, type Visibility } from '@/lib/schemas/visibility'
import {
  DETAIL_SHARING_OPTIONS,
  VISIBILITY_OPTIONS,
  detailSharingValue,
  isSharedDetailValue,
} from '@/lib/visibility-options'
import { noticeActionError } from '@/lib/action-error-notice'

const SAVE_ERROR = 'Could not save. Try again.'
const EVENTS_ID = 'friends-see-events'
const EVENTS_HELP_ID = 'friends-see-events-help'
const DETAILS_ID = 'friends-see-details'
const DETAILS_HELP_ID = 'friends-see-details-help'
const TRIGGER_CLASS = 'h-11 w-44'

interface SharingDefaults {
  readonly defaultVisibility: Visibility
  readonly shareDetailsByDefault: boolean
}

/**
 * "What friends see" on the Me tab (cybond-specs#17): the same two prefs
 * Settings' Calendar section holds, saved the moment one changes through
 * `setSharingDefaults` (one field per call). A failed save puts the old
 * value back and says so in a re-announced alert.
 */
export function FriendsSeeControls(props: SharingDefaults): React.JSX.Element {
  const [values, setValues] = useState<SharingDefaults>({
    defaultVisibility: props.defaultVisibility,
    shareDetailsByDefault: props.shareDetailsByDefault,
  })
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null)
  const attempt = React.useRef(0)
  const [, startSaving] = useTransition()

  function save(patch: Partial<SharingDefaults>): void {
    const previous = values
    setValues({ ...values, ...patch })
    attempt.current += 1
    const current = attempt.current
    setFailedAttempt(null)
    startSaving(async () => {
      let failed: boolean
      try {
        failed = 'error' in (await setSharingDefaults(patch))
      } catch (error) {
        noticeActionError(error)
        failed = true
      }
      if (failed) {
        const reverted = Object.fromEntries(
          Object.keys(patch).map((key) => [key, previous[key as keyof SharingDefaults]]),
        )
        setValues((latest) => ({ ...latest, ...reverted }))
        setFailedAttempt(current)
      }
    })
  }

  return (
    <div>
      <div className="divide-border divide-y">
        <Row
          label="Calendar events"
          htmlFor={EVENTS_ID}
          description="New events start with this"
          descriptionId={EVENTS_HELP_ID}
          trailing={
            <Select
              value={values.defaultVisibility}
              onValueChange={(value) => {
                const parsed = visibilitySchema.safeParse(value)
                if (parsed.success) save({ defaultVisibility: parsed.data })
              }}
            >
              <SelectTrigger
                id={EVENTS_ID}
                aria-label="Calendar events"
                aria-describedby={EVENTS_HELP_ID}
                className={TRIGGER_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VISIBILITY_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <Row
          label="Event and habit details"
          htmlFor={DETAILS_ID}
          description="Location, description and detail blocks"
          descriptionId={DETAILS_HELP_ID}
          trailing={
            <Select
              value={detailSharingValue(values.shareDetailsByDefault)}
              onValueChange={(value) => save({ shareDetailsByDefault: isSharedDetailValue(value) })}
            >
              <SelectTrigger
                id={DETAILS_ID}
                aria-label="Event and habit details"
                aria-describedby={DETAILS_HELP_ID}
                className={TRIGGER_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DETAIL_SHARING_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      </div>
      {failedAttempt !== null && (
        <p key={failedAttempt} role="alert" className="text-destructive-text pt-2 text-sm">
          {SAVE_ERROR}
        </p>
      )}
    </div>
  )
}
