import { z } from 'zod'
import { SITE_URL } from '@/lib/site-routes'

// cybond-specs#17. Pure and client-safe: the Me tab's links and the profile
// page's `?as=friend` parse share it.

/** The `/u/[username]` search param that asks for the friend preview. */
export const FRIEND_PREVIEW_PARAM = 'as'

const friendPreviewSchema = z.literal('friend')

/**
 * True only for `?as=friend`. The page honours it for the OWNER alone; any
 * other viewer's param is ignored, so it can never widen what they see.
 */
export function isFriendPreview(value: unknown): boolean {
  return friendPreviewSchema.safeParse(value).success
}

export function friendPreviewHref(username: string): string {
  return `/u/${username}?${FRIEND_PREVIEW_PARAM}=friend`
}

/** The copyable profile link, on the canonical origin (a published fact, not an env knob). */
export function profileShareUrl(username: string): string {
  return `${SITE_URL}/u/${username}`
}
