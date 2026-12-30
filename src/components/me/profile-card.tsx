import * as React from 'react'
import Link from 'next/link'
import { Eye, Pencil } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage, Button } from '@/lib/ui'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import { computeInitials } from '@/components/profile/profile-header'
import { friendPreviewHref, profileShareUrl } from '@/lib/profile-preview'
import { CopyLinkButton } from './copy-link-button'

const PROFILE_SETTINGS_HREF = '/settings?from=me#profile'
const INLINE_LINK_CLASS =
  'text-foreground focus-visible:ring-ring inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none'

interface ProfileCardProps {
  readonly name: string | null
  /** Null only when no default could be assigned (cybond-specs#15). */
  readonly username: string | null
  readonly image: string | null
  readonly bio: string | null
}

/**
 * The top of the Me tab (cybond-specs#17): avatar, name with Edit, the
 * handle with a copy-link button, bio, and "Preview as a friend sees it".
 * Editing happens in Settings' Profile section, the one place those fields
 * are saved. The page draws the card around it; every target is 44px.
 */
export function ProfileCard({ name, username, image, bio }: ProfileCardProps): React.JSX.Element {
  const displayName = name ?? (username ? `@${username}` : 'Your profile')

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-4 max-[20rem]:flex-col max-[20rem]:items-start">
        <Avatar size="lg">
          {image !== null && <AvatarImage src={image} alt={displayName} data-feedback-widget="" />}
          <AvatarFallback className="bg-surface-raised">
            {computeInitials(name, username ?? '')}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1 max-[20rem]:w-full">
          <div className="flex items-center justify-between gap-3 max-[20rem]:flex-wrap">
            <h2 className="text-foreground min-w-0 text-xl font-semibold wrap-anywhere">
              {displayName}
            </h2>
            <Button asChild variant="outline" size="sm" className="h-11 shrink-0">
              <Link href={PROFILE_SETTINGS_HREF} aria-label="Edit profile">
                <Pencil aria-hidden="true" />
                Edit
                <LinkPendingReporter />
              </Link>
            </Button>
          </div>
          {username !== null ? (
            <div className="-my-1 flex flex-wrap items-center gap-x-2">
              <p className="text-muted-foreground min-w-0 text-sm wrap-anywhere">@{username}</p>
              <CopyLinkButton url={profileShareUrl(username)} />
            </div>
          ) : (
            <Link href={PROFILE_SETTINGS_HREF} className={INLINE_LINK_CLASS}>
              Choose a username
              <LinkPendingReporter />
            </Link>
          )}
        </div>
      </div>
      {bio !== null && bio !== '' && (
        <p className="text-foreground text-sm wrap-anywhere" data-testid="me-bio">
          {bio}
        </p>
      )}
      {username !== null && (
        <Button
          asChild
          variant="outline"
          className="h-11 w-full max-[20rem]:h-auto max-[20rem]:min-h-11 max-[20rem]:whitespace-normal sm:w-auto"
        >
          <Link href={friendPreviewHref(username)}>
            <Eye aria-hidden="true" />
            Preview as a friend sees it
            <LinkPendingReporter />
          </Link>
        </Button>
      )}
    </div>
  )
}

interface FriendCountsProps {
  readonly friends: number
  readonly requests: number
}

/** "Friends N · Requests N", both to `/friends` (requests are incoming ones). */
export function FriendCounts({ friends, requests }: FriendCountsProps): React.JSX.Element {
  return (
    <p className="flex flex-wrap items-center gap-x-4 text-sm">
      <Link href="/friends" className={INLINE_LINK_CLASS}>
        Friends <span className="ml-1 tabular-nums">{friends}</span>
        <LinkPendingReporter />
      </Link>
      <Link href="/friends" className={INLINE_LINK_CLASS}>
        Requests <span className="ml-1 tabular-nums">{requests}</span>
        <LinkPendingReporter />
      </Link>
    </p>
  )
}
