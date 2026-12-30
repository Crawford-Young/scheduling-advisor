import type { ApiFailure } from '@/data/source'

const STILL_HERE = 'What you entered is still here.'

const SERVER = `Cybond couldn't save it just now. ${STILL_HERE} Try again.`

/** Why a check-in was not saved this time, in words. A refusal has a screen of its own. */
const WHY: Readonly<Record<Exclude<ApiFailure['kind'], 'refused'>, string>> = {
  offline: `You're offline, so it isn't saved. ${STILL_HERE} Try again when you're online.`,
  unauthorized: `You're signed out, so it isn't saved. ${STILL_HERE}`,
  rate_limited: `Too many tries just now. ${STILL_HERE} Try again in a minute.`,
  server: SERVER,
  unreadable: SERVER,
}

export function whyNotSaved(kind: keyof typeof WHY): string {
  return WHY[kind]
}
