import type { NotificationPayload } from '@/server/services/interfaces/notification'
import { DEFAULT_USER_TIME_ZONE } from '@/lib/stored-time-zone'
import { resolveTimeZone } from '@/lib/viewer-time-zone'

// The words and addressing of one reminder push. Same wording as the in-app
// card (src/components/reminders/session-reminders.tsx), but written on the
// server, so the clock time is in the zone and format the person has stored.

const MS_PER_MINUTE = 60_000

export interface ReminderPushInput {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly timeZone: string
  readonly use24h: boolean
}

function minutes(count: number): string {
  return `${count} ${count === 1 ? 'minute' : 'minutes'}`
}

/** For a person whose zone is unknown: a clock time would be the wrong one. */
function relativeBody(startAt: Date, now: Date): string {
  const untilStart = startAt.getTime() - now.getTime()
  if (untilStart > 0) return `Starts in ${minutes(Math.ceil(untilStart / MS_PER_MINUTE))}`
  const since = Math.floor(-untilStart / MS_PER_MINUTE)
  return since === 0 ? 'Starting now' : `Started ${minutes(since)} ago`
}

function reminderBody(input: ReminderPushInput, now: Date): string {
  const zone = input.timeZone === DEFAULT_USER_TIME_ZONE ? null : resolveTimeZone(input.timeZone)
  if (zone === null) return relativeBody(input.startAt, now)
  const clock = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: input.use24h ? 'h23' : 'h12',
    timeZone: zone,
  }).format(input.startAt)
  return `${input.startAt.getTime() > now.getTime() ? 'Starts' : 'Started'} at ${clock}`
}

/** The tag is the event's, so a newer push for one event replaces the older one. */
export function reminderPush(input: ReminderPushInput, now: Date): NotificationPayload {
  return {
    title: input.title,
    body: reminderBody(input, now),
    url: `/sessions/${input.id}`,
    tag: input.id,
  }
}

/** A push topic is at most 32 base64url characters: the event's uuid without its dashes. */
export function reminderTopic(eventId: string): string {
  return eventId.replaceAll('-', '')
}
