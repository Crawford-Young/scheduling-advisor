import { z } from 'zod'

/** What a save that opens a series up does with the upcoming sessions it has. */
export const UPCOMING_SHARING = ['keep', 'share'] as const
export type UpcomingSharing = (typeof UPCOMING_SHARING)[number]

/** Kept unless told otherwise: a save that leaves it out opens no session. */
export const upcomingSharingSchema = z.enum(UPCOMING_SHARING).optional()
