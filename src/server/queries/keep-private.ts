import { keepPrivateOffers } from '@/server/core/sharing-choices'

/**
 * The events whose edit dialog offers "Keep private". The owner's own pages
 * only: `userId` is the session user's, and the calendar page is the caller.
 * Never `'use server'`.
 */
export function getKeepPrivateOffers(userId: string): Promise<ReadonlySet<string>> {
  return keepPrivateOffers(userId)
}
