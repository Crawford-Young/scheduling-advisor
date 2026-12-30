import type { SaveCheckInRequest } from '@/api/contract'

export type SaveDayCheckIn = Extract<SaveCheckInRequest, { readonly kind: 'day' }>
export type SaveSessionCheckIn = Extract<SaveCheckInRequest, { readonly kind: 'session' }>

/** The API's limits on typed text (docs/api/api-v1.schema.json). */
export const MAX_NOTE_LENGTH = 500
export const MAX_WEIGHT_LENGTH = 50
