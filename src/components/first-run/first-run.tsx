'use client'
import * as React from 'react'
import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { firstGrapheme } from '@/lib/first-grapheme'
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  FEEDBACK_WIDGET_ATTR,
  Input,
  Label,
  TimeInput,
} from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { setUsername, saveProfile } from '@/server/actions/profile'
import { saveCalendarPrefs } from '@/server/actions/calendar-prefs'
import { completeFirstRun } from '@/server/actions/first-run'
import { FIRST_RUN_STEP_COUNT, isAwakeWindowValid } from '@/lib/first-run'
import {
  minutesToTimeString,
  timeStringToMinutes,
  windDownMinutes,
  windDownTime,
} from '@/lib/time-of-day'
import {
  isUsernameFieldError,
  mapUsernameError,
  USERNAME_ERROR_FALLBACK,
} from '@/lib/username-errors'
import { useBackGuardSweep } from '@/lib/use-back-closes'
import type { DayWindow } from '@/lib/calendar-windows'
import { PROFILE_NAME_MAX } from '@/lib/schemas/profile'
import { USERNAME_RENAME_WINDOW_DAYS } from '@/lib/schemas/username'
import type { FirstRunProfile } from '@/server/queries/first-run'
import type { Visibility } from '@/lib/schemas/visibility'
import type { SignupDeal } from '@/lib/signup-deal'
import { FirstRunStartStep } from './first-run-start-step'
import { noticeActionError, noticeElse, NOTICED } from '@/lib/action-error-notice'
import { focusFell } from '@/components/events/focus-fell'
import { focusMain } from '@/lib/focus-in-place'

const STEP_TITLES = ['Your name', 'Your day', 'Start'] as const
const NAME_REQUIRED = 'Enter your name.'
const NAME_TOO_LONG = `Use ${PROFILE_NAME_MAX} characters at most.`
const NAME_ERROR = 'Could not save your name. Try again.'
const HOURS_ORDER_ERROR = 'Pick a time after you wake up, midnight at the latest.'
const HOURS_ERROR = 'Could not save your hours. Try again.'
const FINISH_ERROR = "Couldn't finish setup. Try again."
const HEADING_ID = 'first-run-step-heading'
const ERROR_ID = 'first-run-error'
const USERNAME_HELP_ID = 'first-run-username-help'
const DAYS_PER_WEEK = 7
const MINUTES_PER_HOUR = 60

type ErrorField = 'username' | 'name' | 'hours'

export interface FirstRunProps {
  readonly profile: FirstRunProfile
  readonly wakeMinutes: number
  readonly sleepMinutes: number
  readonly use24h: boolean
  readonly calendarConnected: boolean
  readonly defaultVisibility: Visibility
  readonly shareDetailsByDefault: boolean
  /** Whether the user has tokens left: Cy is offered on step 3 only then. */
  readonly hasTokens: boolean
  /** The signup deal this account was given (cybond-specs#21), named on step 3; null when none. */
  readonly signupDeal: SignupDeal | null
}

/** A failed save: its counter keys the alert text, so a repeat is announced again. */
interface StepError {
  readonly id: number
  readonly text: string
  /** The field whose value is wrong; null when the save itself failed. */
  readonly field: ErrorField | null
}

interface FieldErrorAria {
  readonly 'aria-invalid'?: true
  readonly 'aria-describedby'?: string
}

/** Ties the alert to a field it is about, after the field's own help text. */
function fieldErrorAria(
  error: StepError | null,
  field: ErrorField,
  helpId?: string,
): FieldErrorAria {
  if (error?.field !== field) return { 'aria-describedby': helpId }
  return {
    'aria-invalid': true,
    'aria-describedby': helpId === undefined ? ERROR_ID : `${helpId} ${ERROR_ID}`,
  }
}

/**
 * The first run (cybond-specs#16): three skippable steps in place of a new
 * user's empty calendar. Next saves what changed through the existing actions;
 * Back keeps its unsaved edits here as a draft, and Skip discards them.
 * Finishing or skipping stamps `users.first_run_done_at` and refreshes into
 * the calendar (Connect alone leaves the page to the Google redirect). Moving
 * between steps focuses the new heading.
 */
export function FirstRun({
  profile,
  wakeMinutes,
  sleepMinutes,
  use24h,
  calendarConnected,
  defaultVisibility,
  shareDetailsByDefault,
  hasTokens,
  signupDeal,
}: FirstRunProps): React.JSX.Element {
  const router = useRouter()
  // The start step's event editor mounts only as it opens.
  useBackGuardSweep()
  const [step, setStep] = useState(0)
  // What is stored, as last read or saved here; null after a save with no answer, which
  // may be stored, so the next Next sends whatever stands in the field.
  const [savedUsername, setSavedUsername] = useState<string | null>(profile.username ?? '')
  // A rename here opens the rename window, which `profile` (read once) cannot know.
  const [renamed, setRenamed] = useState(false)
  const canRename = profile.canRename && !renamed
  const [username, setUsernameDraft] = useState(profile.username ?? '')
  const [savedName, setSavedName] = useState<string | null>((profile.name ?? '').trim())
  const [name, setName] = useState(profile.name ?? '')
  const [wake, setWake] = useState(minutesToTimeString(wakeMinutes))
  const [sleep, setSleep] = useState(windDownTime(sleepMinutes))
  // Next sends the hours only when changed, since another tab may have saved others since.
  const [savedHours, setSavedHours] = useState<{ wake: string; sleep: string } | null>({
    wake,
    sleep,
  })
  const [error, setError] = useState<StepError | null>(null)
  const [isPending, startTransition] = useTransition()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const movedRef = useRef(false)

  useEffect(() => {
    // Not on first render: the page opens at the top, focus moves only on a step change.
    if (movedRef.current) headingRef.current?.focus()
  }, [step])

  function fail(text: string, field: ErrorField | null = null): void {
    setError((current) => ({ id: (current?.id ?? 0) + 1, text, field }))
  }

  function goTo(next: number): void {
    movedRef.current = true
    setError(null)
    setStep(next)
  }

  // The refresh replaces this whole step, and whatever had focus with it.
  const finishedRef = React.useRef(false)
  React.useEffect(
    () => () => {
      if (finishedRef.current && focusFell()) focusMain()
    },
    [],
  )

  // The action revalidates nothing, so `refresh: false` really keeps this page
  // mounted (Connect, until the redirect to Google).
  async function finish(options: { readonly refresh?: boolean } = {}): Promise<boolean> {
    const result = await completeFirstRun().catch(noticeElse(null))
    if (result === NOTICED) return false
    if (result === null || 'error' in result) {
      fail(FINISH_ERROR)
      return false
    }
    if (options.refresh !== false) {
      finishedRef.current = true
      router.refresh()
    }
    return true
  }

  function saveIdentity(): void {
    const trimmedName = name.trim()
    if (trimmedName === '') {
      fail(NAME_REQUIRED, 'name')
      return
    }
    // The field's cap stops typing only; a longer prefilled name can still be edited.
    if (trimmedName !== savedName && trimmedName.length > PROFILE_NAME_MAX) {
      fail(NAME_TOO_LONG, 'name')
      return
    }
    startTransition(async () => {
      if (username !== savedUsername) {
        const result = await setUsername(username).catch(noticeElse(null))
        if (result === NOTICED) return
        if (result === null) {
          setSavedUsername(null)
          return fail(USERNAME_ERROR_FALLBACK)
        }
        if ('error' in result) {
          const field = isUsernameFieldError(result.error) ? 'username' : null
          return fail(mapUsernameError(result.error), field)
        }
        setSavedUsername(username)
        setRenamed(true)
      }
      if (trimmedName !== savedName) {
        try {
          await saveProfile({ name: trimmedName })
        } catch (error) {
          if (noticeActionError(error)) return
          setSavedName(null)
          return fail(NAME_ERROR)
        }
        setSavedName(trimmedName)
      }
      goTo(1)
    })
  }

  function saveHours(): void {
    const workingHoursStart = timeStringToMinutes(wake)
    const workingHoursEnd = windDownMinutes(sleep)
    if (!isAwakeWindowValid(workingHoursStart, workingHoursEnd)) {
      fail(HOURS_ORDER_ERROR, 'hours')
      return
    }
    if (wake === savedHours?.wake && sleep === savedHours.sleep) {
      goTo(2)
      return
    }
    startTransition(async () => {
      const result = await saveCalendarPrefs({ workingHoursStart, workingHoursEnd }).catch(
        noticeElse(null),
      )
      if (result === NOTICED) return
      if (result === null) setSavedHours(null)
      if (result === null || 'error' in result) return fail(HOURS_ERROR)
      setSavedHours({ wake, sleep })
      goTo(2)
    })
  }

  function skip(): void {
    startTransition(async () => {
      await finish()
    })
  }

  return (
    <section aria-labelledby="first-run-title" className="mx-auto w-full max-w-md py-4">
      <h1 id="first-run-title" className="text-foreground text-2xl font-semibold tracking-tight">
        Welcome to Cybond
      </h1>
      <p className="text-muted-foreground mt-1 text-sm">
        Step {step + 1} of {FIRST_RUN_STEP_COUNT}
      </p>
      <h2
        id={HEADING_ID}
        ref={headingRef}
        tabIndex={-1}
        className="text-foreground mt-6 text-lg font-semibold focus:outline-none"
      >
        {STEP_TITLES[step]}
      </h2>

      <div className="bg-card border-border mt-4 flex flex-col gap-4 rounded-xl border p-4 sm:p-6">
        {step === 0 && (
          <>
            <div className="flex items-center gap-3">
              <Avatar>
                <AvatarImage
                  src={profile.image ?? undefined}
                  alt=""
                  {...{ [FEEDBACK_WIDGET_ATTR]: '' }}
                />
                <AvatarFallback className="bg-surface-raised">
                  {firstGrapheme(name || username || 'U').toUpperCase()}
                </AvatarFallback>
              </Avatar>
              {profile.image !== null && (
                <p className="text-muted-foreground text-sm">Photo from your Google account</p>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="first-run-username">Username</Label>
              <Input
                id="first-run-username"
                value={username}
                readOnly={!canRename}
                {...fieldErrorAria(error, 'username', USERNAME_HELP_ID)}
                autoCapitalize="none"
                autoComplete="username"
                className="min-h-11"
                onChange={(e) => setUsernameDraft(e.target.value)}
              />
              <p id={USERNAME_HELP_ID} className="text-muted-foreground text-sm">
                {canRename
                  ? `Your profile link is /u/${username}. After a change, the next one waits ${USERNAME_RENAME_WINDOW_DAYS} days.`
                  : 'You changed it recently; you can change it again later in Settings.'}
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="first-run-name">Name</Label>
              <Input
                id="first-run-name"
                {...fieldErrorAria(error, 'name')}
                value={name}
                autoComplete="name"
                maxLength={PROFILE_NAME_MAX}
                className="min-h-11"
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <div className="flex flex-col gap-2">
              <Label htmlFor="first-run-wake">I&apos;m usually up</Label>
              <TimeInput
                id="first-run-wake"
                {...fieldErrorAria(error, 'hours')}
                label="I'm usually up"
                size="md"
                use24h={use24h}
                value={wake}
                onChange={setWake}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="first-run-sleep">I wind down</Label>
              <TimeInput
                id="first-run-sleep"
                {...fieldErrorAria(error, 'hours')}
                label="I wind down"
                size="md"
                use24h={use24h}
                value={sleep}
                onChange={setSleep}
              />
            </div>
            <p className="text-muted-foreground text-sm">
              Sets the hours your calendar shows; change anytime in Settings.
            </p>
          </>
        )}

        {step === 2 && (
          <FirstRunStartStep
            dayWindows={Array<DayWindow>(DAYS_PER_WEEK).fill({
              wake: timeStringToMinutes(wake) / MINUTES_PER_HOUR,
              sleep: windDownMinutes(sleep) / MINUTES_PER_HOUR,
            })}
            finish={finish}
            calendarConnected={calendarConnected}
            use24h={use24h}
            defaultVisibility={defaultVisibility}
            shareDetailsByDefault={shareDetailsByDefault}
            hasTokens={hasTokens}
            signupDeal={signupDeal}
          />
        )}

        {/* Always mounted so it is a live region before text arrives. */}
        <p id={ERROR_ID} role="alert" className="text-destructive-text text-sm empty:hidden">
          {error !== null && <span key={error.id}>{error.text}</span>}
        </p>

        <div className="flex flex-wrap items-center justify-between gap-2">
          {step < 2 ? (
            <HeldButton
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={skip}
              busy={isPending}
            >
              Skip setup
            </HeldButton>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            {step > 0 && (
              <HeldButton
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => goTo(step - 1)}
                busy={isPending}
              >
                Back
              </HeldButton>
            )}
            {step === 0 && (
              <HeldButton
                type="button"
                className="min-h-11"
                onClick={saveIdentity}
                busy={isPending}
              >
                Next
              </HeldButton>
            )}
            {step === 1 && (
              <HeldButton type="button" className="min-h-11" onClick={saveHours} busy={isPending}>
                Next
              </HeldButton>
            )}
            {step === 2 && (
              <HeldButton
                type="button"
                variant="ghost"
                className="min-h-11"
                onClick={skip}
                busy={isPending}
              >
                Skip
              </HeldButton>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
