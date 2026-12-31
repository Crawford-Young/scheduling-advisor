import * as React from 'react'
import { Avatar, AvatarFallback, AvatarImage } from '@/lib/ui'
import { firstGrapheme } from '@/lib/first-grapheme'
import type { ProfileIdentity } from '@/server/queries/profile'

const INITIALS_WORD_COUNT = 2
const USERNAME_INITIALS_LENGTH = 2

/** First letters of the first `INITIALS_WORD_COUNT` words in `name`, uppercased. */
function initialsFromName(name: string): string {
  const words = name.trim().split(/\s+/)
  return words
    .slice(0, INITIALS_WORD_COUNT)
    .map((word) => firstGrapheme(word))
    .join('')
    .toUpperCase()
}

/** Avatar initials: the name's first two words, else the handle's first two letters. */
export function computeInitials(name: string | null, username: string): string {
  if (name === null) return username.slice(0, USERNAME_INITIALS_LENGTH).toUpperCase()
  return initialsFromName(name)
}

function formatMemberSince(createdAt: Date): string {
  const label = createdAt.toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
  return `Member since ${label}`
}

interface ProfileHeaderProps {
  readonly identity: ProfileIdentity
  readonly action?: React.ReactNode
}

export function ProfileHeader({ identity, action }: ProfileHeaderProps): React.JSX.Element {
  const initials = computeInitials(identity.name, identity.username)
  const displayName = identity.name ?? `@${identity.username}`

  // Avatar beside the name pair only; bio and member-since run the full width
  // under it, so a phone doesn't lose 64px to an empty column.
  const content = (
    <div className="min-w-0 space-y-3">
      <div className="flex items-center gap-4">
        <Avatar size="lg">
          {identity.image !== null && (
            <AvatarImage src={identity.image} alt={displayName} data-feedback-widget="" />
          )}
          <AvatarFallback>{initials}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <h1 className="text-foreground text-2xl font-semibold wrap-anywhere">{displayName}</h1>
          <p className="text-muted-foreground text-sm wrap-anywhere">@{identity.username}</p>
        </div>
      </div>
      {identity.bio !== null && (
        <p className="text-sm wrap-anywhere" data-testid="profile-bio">
          {identity.bio}
        </p>
      )}
      <p className="text-muted-foreground text-sm">{formatMemberSince(identity.createdAt)}</p>
    </div>
  )

  if (action === undefined) return content

  // Phones: the action is a full-width row under the identity; from sm it
  // sits top right, beside the name.
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      {content}
      {action}
    </div>
  )
}
