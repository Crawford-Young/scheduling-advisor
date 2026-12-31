import type { PhoneNotifications } from './phone-notifications'

/** A browser has no notifications that the page sets ahead. */
export function getPhoneNotifications(): PhoneNotifications | null {
  return null
}
