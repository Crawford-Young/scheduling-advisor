'use client'

import * as React from 'react'
import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { StaggerReveal, toast } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { focusFell } from '@/components/events/focus-fell'
import { StickyActionBar } from '@/components/ui-shims/sticky-action-bar'
import { saveCalendarPrefs } from '@/server/actions/calendar-prefs'
import { setUsername, saveProfile } from '@/server/actions/profile'
import { setBirthYear } from '@/server/actions/day-ratings'
import { setTimeZone } from '@/server/actions/time-zone'
import { STICKY_BAR_FAB_CLEARANCE_CLASS } from '@/lib/shell-padding'
import { parseBirthYearInput } from '@/lib/day-rating'
import { mapUsernameError } from '@/lib/username-errors'
import type { DistanceUnit, MassUnit } from '@/lib/units'
import {
  buildCalendarDraft,
  CalendarSection,
  changedCalendarPrefs,
  hoursProblem,
  settleCalendarDraft,
  type CalendarDraft,
  type CalendarInitial,
} from './calendar-section'
import { calendarInitial } from './calendar-initial'
import { DayOverridesSection } from './day-overrides-section'
import { changedValues, settleFields } from '@/lib/field-changes'
import { ProfileSection, type ProfileDraft } from './profile-section'
import { noticeActionError } from '@/lib/action-error-notice'
import { BIRTH_YEAR_SAVE_FAILED } from '@/lib/refusals'
import { UnsureSave } from '@/components/forms/unsure-save'
import { cn } from '@/lib/utils'

const BLANK_NAME = 'Your name can’t be blank. Your name, bio and units aren’t saved yet.'
const CALENDAR_ERROR = 'Could not save calendar settings — try again.'
const BIRTH_YEAR_ERROR = 'Could not save birth year — try again.'
const TIME_ZONE_ERROR = 'Could not save time zone — try again.'
const USERNAME_ERROR_ID = 'username-error'
const BIRTH_YEAR_ERROR_ID = 'birth-year-error'
/** Two presses closer together than this count as one double press. */
const DOUBLE_PRESS_MS = 500

interface SettingsDraft {
  readonly profile: ProfileDraft
  readonly calendar: CalendarDraft
  readonly timeZone: string
}

interface SaveErrors {
  readonly profile?: string
  readonly username?: string
  readonly birthYear?: string
  readonly calendar?: string
  readonly timeZone?: string
}

interface ErrorLine {
  readonly id: string
  readonly text: string
}

interface SettingsFormProps extends CalendarInitial {
  readonly initialName: string
  readonly initialBio: string
  readonly initialUsername: string
  readonly initialBirthYear: number | null
  readonly initialMassUnit: MassUnit
  readonly initialDistanceUnit: DistanceUnit
  /** The stored `users.timezone` as `settingsTimeZone` reads it: canonical, empty while unset (#362); a raw offset as Intl spells it (`-05:00`) when a hand-written row holds one. */
  readonly initialTimeZone: string
  /** The zones the Time zone select offers; holds a set `initialTimeZone`. */
  readonly timeZoneOptions: readonly string[]
  /** Sections that save on their own (Integrations), rendered after Calendar. */
  readonly children?: React.ReactNode
}

type ProfileFields = Pick<ProfileDraft, 'name' | 'bio' | 'massUnit' | 'distanceUnit'>

/** The profile fields `saveProfile` takes; username and birth year save on their own. */
function profileFields({ name, bio, massUnit, distanceUnit }: ProfileDraft): ProfileFields {
  return { name, bio, massUnit, distanceUnit }
}

/**
 * Owns every saved setting as a draft against a baseline: one Save in a
 * sticky bar (shown only while something differs) sends just the fields that
 * changed, and the answer brings in what is stored for the rest, which may have
 * changed on another page. The bar is a sibling of the reveal, never inside it:
 * the reveal's transformed wrappers would stop `position: sticky` from
 * sticking.
 */
export function SettingsForm({
  initialName,
  initialBio,
  initialUsername,
  initialBirthYear,
  initialMassUnit,
  initialDistanceUnit,
  initialTimeZone,
  timeZoneOptions,
  children,
  ...initialCalendar
}: SettingsFormProps): React.JSX.Element {
  const router = useRouter()
  const [baseline, setBaseline] = useState<SettingsDraft>(() => ({
    profile: {
      name: initialName,
      bio: initialBio,
      username: initialUsername,
      birthYear: initialBirthYear === null ? '' : String(initialBirthYear),
      massUnit: initialMassUnit,
      distanceUnit: initialDistanceUnit,
    },
    calendar: buildCalendarDraft(initialCalendar),
    timeZone: initialTimeZone,
  }))
  const [draft, setDraft] = useState<SettingsDraft>(baseline)
  // A stored zone the page re-renders with becomes the saved one: on a first
  // visit the browser capture writes after the page has read it (#369). An
  // untouched select follows it; a zone picked since stays the draft.
  const [seenTimeZone, setSeenTimeZone] = useState(initialTimeZone)
  if (initialTimeZone !== seenTimeZone) {
    setSeenTimeZone(initialTimeZone)
    setBaseline({ ...baseline, timeZone: initialTimeZone })
    if (draft.timeZone === baseline.timeZone) setDraft({ ...draft, timeZone: initialTimeZone })
  }
  const [errors, setErrors] = useState<SaveErrors>({})
  // A save may or may not be stored: nothing more is sent until the page is reloaded.
  const [unsure, setUnsure] = useState(false)
  // Keys the alert lines, so an identical repeated failure is announced again.
  const [attempt, setAttempt] = useState(0)
  const formRef = useRef<HTMLDivElement>(null)
  const returnedAt = useRef(0)
  const wasDirty = useRef(false)
  const focusedRef = useRef<HTMLElement | null>(null)
  const editedRef = useRef<HTMLElement | null>(null)
  // Where focus goes once the bar leaves: the field last changed, after a key press.
  const returnRef = useRef<HTMLElement | null>(null)
  const [isSaving, startSaving] = useTransition()

  const profileChanges = changedValues(
    profileFields(baseline.profile),
    profileFields(draft.profile),
  )
  const profileDirty = Object.keys(profileChanges).length > 0
  const usernameDirty = draft.profile.username !== baseline.profile.username
  const birthYearDirty = draft.profile.birthYear !== baseline.profile.birthYear
  const calendarChanges = changedCalendarPrefs(baseline.calendar, draft.calendar)
  const calendarDirty = Object.keys(calendarChanges).length > 0
  const timeZoneDirty = draft.timeZone !== baseline.timeZone
  const dirty = profileDirty || usernameDirty || birthYearDirty || calendarDirty || timeZoneDirty

  // The bar holds the focused Save/Discard; when it unmounts focus would fall
  // to <body>, so hand it on: to `returnRef`, else the form container.
  useEffect(() => {
    if (wasDirty.current && !dirty && focusFell()) {
      returnRef.current?.focus()
      returnedAt.current = Date.now()
      if (focusFell()) formRef.current!.focus()
    }
    wasDirty.current = dirty
  }, [dirty])

  // Tab's own scroll follows a text field's caret, which can leave the field under the save bar.
  // Not on every focus: a scroll under a mouse press would spoil selecting text by dragging.
  function keepInView({ key, target }: React.KeyboardEvent<HTMLElement>): void {
    if (key === 'Tab') (target as HTMLElement).scrollIntoView({ block: 'nearest' })
  }

  // Portals (a select's list) bubble focus here too, and their nodes do not last.
  function trackFocus({ target, currentTarget }: React.FocusEvent<HTMLElement>): void {
    if (!currentTarget.contains(target)) return
    focusedRef.current = target
  }

  // A double or held Enter on Save would go on to flip the switch that focus came back to.
  function holdRepeat(event: React.KeyboardEvent<HTMLElement>): void {
    const target = event.target as HTMLElement
    if (event.key !== 'Enter' && event.key !== ' ') return
    if (target !== returnRef.current || target.matches('input, textarea')) return
    if (event.repeat || Date.now() - returnedAt.current < DOUBLE_PRESS_MS) event.preventDefault()
  }

  // A pointer press (`detail` above 0) would be scrolled away from where it was.
  function rememberReturn({ detail }: React.MouseEvent): void {
    returnRef.current = detail === 0 ? editedRef.current : null
  }

  function edit(next: Partial<SettingsDraft>): void {
    editedRef.current = focusedRef.current
    setDraft((prev) => ({ ...prev, ...next }))
    setErrors({})
  }

  function discard(): void {
    setDraft(baseline)
    setErrors({})
  }

  function save(): void {
    // The button uses aria-disabled, not disabled (which drops focus), so a
    // press while unsure still lands here.
    if (unsure) return
    const sent = draft
    setErrors({})
    setAttempt((n) => n + 1)
    startSaving(async () => {
      const failed: { -readonly [K in keyof SaveErrors]: SaveErrors[K] } = {}
      let saved = baseline
      let storedProfile: Partial<ProfileFields> = {}
      let storedCalendar: CalendarDraft | null = null
      let noticed = false
      let unclear = false
      // A call that threw either got no answer, so nobody knows what is stored, or
      // was turned away, which the notice explains (signed out, an older build).
      const threw = (explained: boolean): void => {
        if (explained) noticed = true
        else unclear = true
      }
      if (profileChanges.name?.trim() === '') {
        failed.profile = BLANK_NAME
      } else if (profileDirty) {
        try {
          const { name, bio, massUnit, distanceUnit } = await saveProfile(profileChanges)
          storedProfile = { name: name ?? '', bio: bio ?? '', massUnit, distanceUnit }
          saved = { ...saved, profile: { ...saved.profile, ...storedProfile } }
        } catch (error) {
          threw(noticeActionError(error))
        }
      }
      if (usernameDirty) {
        try {
          const result = await setUsername(sent.profile.username)
          if ('error' in result) {
            failed.username = mapUsernameError(result.error)
          } else {
            saved = { ...saved, profile: { ...saved.profile, username: sent.profile.username } }
          }
        } catch (error) {
          threw(noticeActionError(error))
        }
      }
      if (birthYearDirty) {
        const parsed = parseBirthYearInput(sent.profile.birthYear, new Date())
        if ('error' in parsed) {
          failed.birthYear = parsed.error
        } else {
          try {
            const result = await setBirthYear(parsed.birthYear)
            if ('data' in result) {
              saved = {
                ...saved,
                profile: { ...saved.profile, birthYear: sent.profile.birthYear },
              }
            } else if (result.error === BIRTH_YEAR_SAVE_FAILED) {
              unclear = true
            } else {
              failed.birthYear = BIRTH_YEAR_ERROR
            }
          } catch (error) {
            threw(noticeActionError(error))
          }
        }
      }
      const wrongHours = calendarDirty ? hoursProblem(sent.calendar) : null
      if (wrongHours !== null) {
        failed.calendar = wrongHours
      } else if (calendarDirty) {
        try {
          const result = await saveCalendarPrefs(calendarChanges)
          if ('data' in result) {
            storedCalendar = buildCalendarDraft(calendarInitial(result.data))
            // Off stores no number of days, so the one on screen stays.
            if (!storedCalendar.ttlEnabled) {
              storedCalendar = { ...storedCalendar, ttlDays: sent.calendar.ttlDays }
            }
            saved = { ...saved, calendar: storedCalendar }
          } else {
            failed.calendar = CALENDAR_ERROR
          }
        } catch (error) {
          threw(noticeActionError(error))
        }
      }
      if (timeZoneDirty) {
        try {
          const result = await setTimeZone({ timeZone: sent.timeZone })
          if ('data' in result) {
            saved = { ...saved, timeZone: sent.timeZone }
          } else {
            failed.timeZone = TIME_ZONE_ERROR
          }
        } catch (error) {
          threw(noticeActionError(error))
        }
      }
      // A zone the page re-rendered with mid-save stays the baseline's unless
      // this save wrote one.
      setBaseline((prev) => (timeZoneDirty ? saved : { ...saved, timeZone: prev.timeZone }))
      setDraft((prev) => ({
        ...prev,
        profile: settleFields<ProfileDraft>(prev.profile, sent.profile, storedProfile),
        calendar: storedCalendar
          ? settleCalendarDraft(prev.calendar, sent.calendar, storedCalendar)
          : prev.calendar,
      }))
      // One unclear call makes the whole save unclear, so its notice stands alone.
      setUnsure(unclear)
      setErrors(unclear ? {} : failed)
      if (!noticed && !unclear && Object.keys(failed).length === 0) toast.success('Settings saved.')
      // Re-render the server props: the sidebar and other pages pick up the
      // saved values. A refresh is a programmatic navigation, so it runs in a
      // React transition, or the view transition aborts it.
      if (saved !== baseline) React.startTransition(() => router.refresh())
    })
  }

  const errorLines = [
    errors.profile && { id: 'profile-error', text: errors.profile },
    errors.username && { id: USERNAME_ERROR_ID, text: errors.username },
    errors.birthYear && { id: BIRTH_YEAR_ERROR_ID, text: errors.birthYear },
    errors.calendar && { id: 'calendar-error', text: errors.calendar },
    errors.timeZone && { id: 'time-zone-error', text: errors.timeZone },
  ].filter((line): line is ErrorLine => Boolean(line))

  return (
    <div
      ref={formRef}
      tabIndex={-1}
      role="group"
      aria-label="Settings"
      data-settings-form
      className="outline-none"
      onFocus={trackFocus}
      onKeyDownCapture={holdRepeat}
      onKeyUp={keepInView}
    >
      {/* Mounted before the bar, so its words are read once each time it appears.
        First: a hidden line placed last can change the spacing above it. */}
      <p role="status" data-unsaved-announcer="" className="sr-only">
        {dirty ? 'You have unsaved changes.' : ''}
      </p>
      {/* While the save bar shows, a control reached by Tab scrolls clear of it. */}
      <StaggerReveal className="space-y-6 [&_:is(a,button,input,select,textarea,[tabindex])]:scroll-mb-[calc(var(--sticky-action-bar-height,0px)+--spacing(2))]">
        <ProfileSection
          draft={draft.profile}
          onChange={(profile) => edit({ profile })}
          savedUsername={baseline.profile.username}
          usernameErrorId={errors.username ? USERNAME_ERROR_ID : undefined}
          birthYearErrorId={errors.birthYear ? BIRTH_YEAR_ERROR_ID : undefined}
        />
        <CalendarSection
          draft={draft.calendar}
          onChange={(calendar) => edit({ calendar })}
          timeZone={draft.timeZone}
          timeZoneOptions={timeZoneOptions}
          onTimeZoneChange={(timeZone) => edit({ timeZone })}
        />
        <DayOverridesSection
          overrides={draft.calendar.dayOverrides}
          defaults={{ wake: draft.calendar.wake, sleep: draft.calendar.sleep }}
          use24h={draft.calendar.use24h}
          onChange={(dayOverrides) => edit({ calendar: { ...draft.calendar, dayOverrides } })}
        />
        {children}
      </StaggerReveal>
      {(dirty || unsure) && (
        // The bar cancels the shell's md:pb-24 and the Cy fab lifts above it,
        // so from md the fab clearance moves above the bar (md:mt-24).
        <StickyActionBar
          label="Unsaved changes"
          className={`mt-6 ${STICKY_BAR_FAB_CLEARANCE_CLASS}`}
        >
          {unsure && (
            <div className="mb-2">
              <UnsureSave />
            </div>
          )}
          {errorLines.map((line) => (
            <p
              key={`${line.id}-${attempt}`}
              id={line.id}
              role="alert"
              className="text-destructive-text mb-2 text-sm"
            >
              {line.text}
            </p>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <HeldButton
              size="lg"
              busy={isSaving}
              aria-disabled={unsure}
              className={cn(unsure && 'cursor-not-allowed opacity-50')}
              onClick={(event) => {
                rememberReturn(event)
                save()
              }}
            >
              {isSaving ? 'Saving…' : 'Save'}
            </HeldButton>
            <HeldButton
              size="lg"
              variant="ghost"
              busy={isSaving}
              onClick={(event) => {
                rememberReturn(event)
                discard()
              }}
            >
              Discard
            </HeldButton>
          </div>
        </StickyActionBar>
      )}
    </div>
  )
}
