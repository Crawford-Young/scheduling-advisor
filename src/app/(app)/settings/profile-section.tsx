'use client'

import * as React from 'react'
import { useState, useSyncExternalStore, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  Input,
  Label,
  Switch,
  Textarea,
} from '@/lib/ui'
import { CARD_TITLE_CLASS } from '@/lib/card-heading'
import {
  getIntroServerSnapshot,
  getIntroSnapshot,
  setIntroEnabled,
  subscribeIntro,
} from '@/lib/intro-preference'
import { setUsername, updateProfile } from '@/server/actions/profile'
import { PROFILE_NAME_MAX, PROFILE_BIO_MAX } from '@/lib/schemas/profile'
import { sanitizeUsernameInput, USERNAME_MAX, USERNAME_MIN } from '@/lib/schemas/username'
import { mapUsernameError, USERNAME_ERROR_FALLBACK } from '@/lib/username-errors'

type SaveStatus = 'idle' | 'saved' | 'error'

interface ProfileSectionProps {
  readonly initialName: string
  readonly initialBio: string
  readonly initialUsername: string
}

export function ProfileSection({
  initialName,
  initialBio,
  initialUsername,
}: ProfileSectionProps): React.JSX.Element {
  const router = useRouter()
  const [name, setName] = useState(initialName)
  const [bio, setBio] = useState(initialBio)
  const [profileStatus, setProfileStatus] = useState<SaveStatus>('idle')
  const [isProfilePending, startProfileTransition] = useTransition()

  const [username, setUsernameValue] = useState(initialUsername)
  const [usernameStatus, setUsernameStatus] = useState<SaveStatus>('idle')
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [isUsernamePending, startUsernameTransition] = useTransition()

  const profileDirty = name !== initialName || bio !== initialBio

  // Re-render the server props after a save: the saved values become the new
  // initial ones (Save is no longer dirty) and the sidebar Profile and "View
  // public profile" links pick up a new username. A refresh is a programmatic
  // navigation, so it runs inside a transition (experimental.viewTransition).
  function refreshSaved(): void {
    React.startTransition(() => router.refresh())
  }

  function handleProfileSave(): void {
    startProfileTransition(async () => {
      try {
        await updateProfile({ name, bio })
        setProfileStatus('saved')
        refreshSaved()
      } catch {
        setProfileStatus('error')
      }
    })
  }

  function handleUsernameSave(): void {
    startUsernameTransition(async () => {
      try {
        const result = await setUsername(username)
        if ('error' in result) {
          setUsernameError(mapUsernameError(result.error))
          setUsernameStatus('error')
          return
        }
        setUsernameError(null)
        setUsernameStatus('saved')
        refreshSaved()
      } catch {
        setUsernameError(USERNAME_ERROR_FALLBACK)
        setUsernameStatus('error')
      }
    })
  }

  return (
    <Card>
      <CardHeader>
        <h2 className={CARD_TITLE_CLASS}>Profile</h2>
        <CardDescription>How you appear to other people on Cybond.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="name">Name</Label>
          <Input
            id="name"
            value={name}
            maxLength={PROFILE_NAME_MAX}
            onChange={(e) => {
              setName(e.target.value)
              setProfileStatus('idle')
            }}
            className="max-w-xs"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="bio">Bio</Label>
          <Textarea
            id="bio"
            value={bio}
            maxLength={PROFILE_BIO_MAX}
            onChange={(e) => {
              setBio(e.target.value)
              setProfileStatus('idle')
            }}
          />
          <p className="text-muted-foreground text-xs">
            {bio.length}/{PROFILE_BIO_MAX}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Button
            aria-label="Save profile"
            onClick={handleProfileSave}
            disabled={isProfilePending || !profileDirty}
          >
            {isProfilePending ? 'Saving…' : 'Save'}
          </Button>
          {profileStatus === 'error' && (
            <p role="alert" className="text-destructive-text text-xs">
              Could not save profile — try again.
            </p>
          )}
          {/* Always mounted, so "saved" is an insertion a screen reader announces. */}
          <p role="status" className="text-success-text text-xs">
            {profileStatus === 'saved' && 'Profile saved.'}
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="username">Username</Label>
          <div className="flex gap-3">
            <Input
              id="username"
              value={username}
              maxLength={USERNAME_MAX}
              onChange={(e) => {
                setUsernameValue(sanitizeUsernameInput(e.target.value))
                setUsernameStatus('idle')
                setUsernameError(null)
              }}
              placeholder="your_username"
              className="max-w-xs"
            />
            <Button
              aria-label="Save username"
              onClick={handleUsernameSave}
              disabled={
                isUsernamePending || username === initialUsername || username.length < USERNAME_MIN
              }
            >
              {isUsernamePending ? 'Saving…' : 'Save'}
            </Button>
          </div>
          {/* A polite region that is already mounted (the help line is in it, so
              an empty one adds no gap): "Username saved." is announced on insertion. */}
          <div aria-live="polite" className="space-y-2">
            <p className="text-muted-foreground text-xs">
              Friends find you by username. 3–20 characters, lowercase letters, numbers,
              underscores.
            </p>
            {usernameStatus === 'saved' && (
              <p className="text-success-text text-xs">Username saved.</p>
            )}
          </div>
          {usernameStatus === 'error' && (
            <p role="alert" className="text-destructive-text text-xs">
              {usernameError}
            </p>
          )}
        </div>

        {initialUsername !== '' ? (
          <Link
            href={`/u/${initialUsername}`}
            className="text-foreground text-xs font-medium underline underline-offset-4"
          >
            View public profile
          </Link>
        ) : (
          <p className="text-muted-foreground text-xs">Set a username to get your profile page.</p>
        )}

        <IntroRow />
      </CardContent>
    </Card>
  )
}

const INTRO_SWITCH_ID = 'show-intro'
const INTRO_HELP_ID = 'show-intro-help'

/**
 * Show intro animation (#128): browser-local, so it reads and writes
 * localStorage, applies at once with no Save, and covers this browser only.
 * Read through `useSyncExternalStore`, never a `useState` initializer, so the
 * server render and hydration agree. Same row shape as Calendar's "24-hour
 * time". Its own `mt-6` (the Calendar card's 24 px group gap) sets it apart:
 * `space-y-4` would put its margin on the link above, an inline `<a>`, where a
 * vertical margin does nothing.
 */
function IntroRow(): React.JSX.Element {
  const intro = useSyncExternalStore(subscribeIntro, getIntroSnapshot, getIntroServerSnapshot)
  const [saveFailed, setSaveFailed] = useState(false)
  const unavailable = intro === 'unavailable'

  return (
    <div className="mt-6 flex items-center gap-3">
      <Switch
        id={INTRO_SWITCH_ID}
        aria-label="Show intro animation"
        aria-describedby={INTRO_HELP_ID}
        checked={intro === 'on'}
        disabled={unavailable}
        onCheckedChange={(checked) => setSaveFailed(!setIntroEnabled(checked))}
      />
      <div className="space-y-0.5">
        <Label htmlFor={INTRO_SWITCH_ID}>Show intro animation</Label>
        <p id={INTRO_HELP_ID} className="text-muted-foreground text-xs">
          {unavailable
            ? 'Your browser is blocking site storage, so this cannot be saved.'
            : 'Plays once on your next visit.'}
        </p>
        {saveFailed && (
          <p role="alert" className="text-destructive-text text-xs">
            Could not save this choice in your browser.
          </p>
        )}
      </div>
    </div>
  )
}
