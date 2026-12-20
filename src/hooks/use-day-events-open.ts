import { createStoredFlag } from './create-stored-flag'

export const DAY_EVENTS_OPEN_STORAGE_KEY = 'cybond:day-check-in-events-open'

/**
 * Whether the day check-in's Did / Didn't list is expanded, remembered per
 * browser in localStorage. Collapsed on the server and until storage is read
 * after hydration (see `createStoredFlag`).
 */
export const useDayEventsOpen = createStoredFlag(DAY_EVENTS_OPEN_STORAGE_KEY)
