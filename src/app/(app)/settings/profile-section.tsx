'use client'

import * as React from 'react'
import { useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from '@/lib/ui'
import { ThemeRow } from '@/components/settings/theme-row'
import { Row } from '@/components/ui-shims/row'
import {
  getIntroServerSnapshot,
  getIntroSnapshot,
  setIntroEnabled,
  subscribeIntro,
} from '@/lib/intro-preference'
import { PROFILE_NAME_MAX, PROFILE_BIO_MAX } from '@/lib/schemas/profile'
import { sanitizeUsernameInput, USERNAME_MAX } from '@/lib/schemas/username'
import type { DistanceUnit, MassUnit } from '@/lib/units'
import { SettingsSection } from './settings-section'

export interface ProfileDraft {
  readonly name: string
  readonly bio: string
  readonly username: string
  /** The birth year as typed: digits only, '' for none (cybond-specs#34). */
  readonly birthYear: string
  /** Display units for goal measures (cybond-specs#39). */
  readonly massUnit: MassUnit
  readonly distanceUnit: DistanceUnit
}

interface ProfileSectionProps {
  readonly draft: ProfileDraft
  readonly onChange: (next: ProfileDraft) => void
  /** The username as saved: the public profile link must not follow the draft. */
  readonly savedUsername: string
  /** Set while the save bar shows a username error; the field points at it. */
  readonly usernameErrorId?: string
  /** Set while the save bar shows a birth-year error; the field points at it. */
  readonly birthYearErrorId?: string
}

const USERNAME_HELP_ID = 'username-help'

/** Name, bio and username fields (saved by the one Save), plus the theme and intro switch. */
export function ProfileSection({
  draft,
  onChange,
  savedUsername,
  usernameErrorId,
  birthYearErrorId,
}: ProfileSectionProps): React.JSX.Element {
  const usernameDescribedBy = usernameErrorId
    ? `${USERNAME_HELP_ID} ${usernameErrorId}`
    : USERNAME_HELP_ID

  return (
    <SettingsSection id="profile" title="Profile">
      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="name">Name</Label>
          <Input
            id="name"
            value={draft.name}
            maxLength={PROFILE_NAME_MAX}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-3">
            <Label htmlFor="bio">Bio</Label>
            <span className="text-muted-foreground text-xs">
              {draft.bio.length}/{PROFILE_BIO_MAX}
            </span>
          </div>
          <Textarea
            id="bio"
            value={draft.bio}
            maxLength={PROFILE_BIO_MAX}
            onChange={(e) => onChange({ ...draft, bio: e.target.value })}
          />
        </div>
        <div className="space-y-2">
          {/* The link rides the label line; -my-3 keeps its 44px target from
              growing the line. */}
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="username">Username</Label>
            {savedUsername !== '' && (
              <Link
                href={`/u/${savedUsername}`}
                className="text-foreground -my-3 inline-flex min-h-11 items-center text-xs font-medium underline underline-offset-4"
              >
                View public profile
              </Link>
            )}
          </div>
          <Input
            id="username"
            value={draft.username}
            maxLength={USERNAME_MAX}
            placeholder="your_username"
            aria-invalid={usernameErrorId ? true : undefined}
            aria-describedby={usernameDescribedBy}
            onChange={(e) =>
              onChange({ ...draft, username: sanitizeUsernameInput(e.target.value) })
            }
          />
          <p id={USERNAME_HELP_ID} className="text-muted-foreground text-xs">
            Friends find you by username. 3–20 characters, lowercase letters, numbers, underscores.
          </p>
          {savedUsername === '' && (
            <p className="text-muted-foreground text-xs">
              Set a username to get your profile page.
            </p>
          )}
        </div>
        <BirthYearField
          value={draft.birthYear}
          onChange={(birthYear) => onChange({ ...draft, birthYear })}
          errorId={birthYearErrorId}
        />
      </div>
      <ul className="divide-border mt-4 divide-y">
        <li>
          <UnitRow
            id="mass-unit"
            label="Weight unit"
            value={draft.massUnit}
            options={MASS_UNIT_OPTIONS}
            onChange={(massUnit) => onChange({ ...draft, massUnit })}
          />
        </li>
        <li>
          <UnitRow
            id="distance-unit"
            label="Distance unit"
            value={draft.distanceUnit}
            options={DISTANCE_UNIT_OPTIONS}
            onChange={(distanceUnit) => onChange({ ...draft, distanceUnit })}
          />
        </li>
      </ul>
      {/* Kept in this browser and applied at once: neither joins the one Save. */}
      <div className="divide-border border-border mt-4 divide-y border-t">
        <ThemeRow />
        <IntroRow />
      </div>
    </SettingsSection>
  )
}

interface UnitOption<T extends string> {
  readonly value: T
  readonly label: string
}

const MASS_UNIT_OPTIONS: readonly UnitOption<MassUnit>[] = [
  { value: 'kg', label: 'Kilograms (kg)' },
  { value: 'lb', label: 'Pounds (lb)' },
]
const DISTANCE_UNIT_OPTIONS: readonly UnitOption<DistanceUnit>[] = [
  { value: 'km', label: 'Kilometres (km)' },
  { value: 'mi', label: 'Miles (mi)' },
]

interface UnitRowProps<T extends string> {
  readonly id: string
  readonly label: string
  readonly value: T
  readonly options: readonly UnitOption<T>[]
  readonly onChange: (next: T) => void
}

/** How goal values show (cybond-specs#39); values are stored canonical, so a change is display only. */
function UnitRow<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
}: UnitRowProps<T>): React.JSX.Element {
  return (
    <Row
      label={label}
      htmlFor={id}
      trailing={
        <Select value={value} onValueChange={(next) => onChange(next as T)}>
          <SelectTrigger id={id} aria-label={label} className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  )
}

const BIRTH_YEAR_ID = 'birth-year'
const BIRTH_YEAR_HELP_ID = 'birth-year-help'
const BIRTH_YEAR_DIGITS = 4

interface BirthYearFieldProps {
  readonly value: string
  readonly onChange: (next: string) => void
  readonly errorId?: string
}

/**
 * Optional, private birth year (cybond-specs#34): it only draws the
 * life-in-weeks view on /check-in. Digits only; the page's one Save checks
 * the range and sends it. Clear empties it and keeps focus on the field, since
 * the button goes away with the value.
 */
function BirthYearField({ value, onChange, errorId }: BirthYearFieldProps): React.JSX.Element {
  const inputRef = React.useRef<HTMLInputElement>(null)
  const describedBy = errorId ? `${BIRTH_YEAR_HELP_ID} ${errorId}` : BIRTH_YEAR_HELP_ID

  return (
    <div className="space-y-2">
      <Label htmlFor={BIRTH_YEAR_ID}>Birth year</Label>
      <div className="flex items-center gap-3">
        <Input
          ref={inputRef}
          id={BIRTH_YEAR_ID}
          className="w-28"
          value={value}
          inputMode="numeric"
          autoComplete="bday-year"
          aria-invalid={errorId ? true : undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, BIRTH_YEAR_DIGITS))}
        />
        {value !== '' && (
          <Button
            type="button"
            size="lg"
            variant="ghost"
            aria-label="Clear birth year"
            className="min-h-11 px-3"
            onClick={() => {
              inputRef.current!.focus()
              onChange('')
            }}
          >
            Clear
          </Button>
        )}
      </div>
      <p id={BIRTH_YEAR_HELP_ID} className="text-muted-foreground text-xs">
        Used only to draw your life-in-weeks view. Private; never shared with friends or Cy.
      </p>
    </div>
  )
}

const INTRO_SWITCH_ID = 'show-intro'
const INTRO_HELP_ID = 'show-intro-help'

/**
 * Show intro animation (#128): browser-local, so it reads and writes
 * localStorage, applies at once with no Save, and covers this browser only.
 * Read through `useSyncExternalStore`, never a `useState` initializer, so the
 * server render and hydration agree. The last Row of Profile.
 */
function IntroRow(): React.JSX.Element {
  const intro = useSyncExternalStore(subscribeIntro, getIntroSnapshot, getIntroServerSnapshot)
  const [saveFailed, setSaveFailed] = useState(false)
  const unavailable = intro === 'unavailable'

  return (
    <Row
      label="Show intro animation"
      htmlFor={INTRO_SWITCH_ID}
      description={
        unavailable
          ? 'Your browser is blocking site storage, so this cannot be saved.'
          : 'Plays once on your next visit.'
      }
      descriptionId={INTRO_HELP_ID}
      trailing={
        <Switch
          id={INTRO_SWITCH_ID}
          aria-describedby={INTRO_HELP_ID}
          checked={intro === 'on'}
          disabled={unavailable}
          onCheckedChange={(checked) => setSaveFailed(!setIntroEnabled(checked))}
        />
      }
    >
      {saveFailed && (
        <p role="alert" className="text-destructive-text text-xs">
          Could not save this choice in your browser.
        </p>
      )}
    </Row>
  )
}
