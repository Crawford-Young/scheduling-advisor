import type { Email } from '@/server/email/send'
import { EMAIL_CODE_MINUTES } from '@/server/emailed-code'
import type { EmailCodePurpose, IssuedCode } from './email-code'
import { RESET_FINISH_DAYS, RESET_WAIT_HOURS, type Reset } from './reset'

// What a reset says by email (docs/agents/mfa.md). Pure: words in, words out.
// Plain text, so nothing in it can be dressed up or tracked.

const SIGN_OFF = 'Cybond'

/** Whose email it is, and the zone its times are written in. */
export interface Addressee {
  readonly email: string
  readonly timeZone: string
}

/** Who cancelled: a device by its coarse name, null when that is unknown, or the emailed link. */
export interface CancellingDevice {
  readonly device: string | null
  /** It was not signed in yet, and passed the second step just now. */
  readonly signingIn?: true
}

export type CancelledBy = 'link' | CancellingDevice

export function when(at: Date, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }
  try {
    return at.toLocaleString('en-US', { ...options, timeZone })
  } catch {
    // A zone this runtime does not know must not keep a warning from going out.
    return at.toLocaleString('en-US', { ...options, timeZone: 'UTC' })
  }
}

const MINUTE_MS = 60_000

/** When something can be done from: never a minute too early. */
export function whenFrom(at: Date, timeZone: string): string {
  return when(new Date(Math.ceil(at.getTime() / MINUTE_MS) * MINUTE_MS), timeZone)
}

const text = (...paragraphs: readonly string[]): string => [...paragraphs, SIGN_OFF].join('\n\n')

const CODE_FOR: Readonly<Record<EmailCodePurpose, string>> = {
  'reset-start': 'start resetting the second step of your Cybond account',
  'reset-finish': 'finish resetting the second step of your Cybond account',
  'set-up': 'set up a new second step for your Cybond account',
}

export function codeEmail(to: string, purpose: EmailCodePurpose, { id, code }: IssuedCode): Email {
  return {
    to,
    subject: 'Your Cybond code',
    text: text(
      `Your code to ${CODE_FOR[purpose]}:`,
      code,
      `It works once, for ${EMAIL_CODE_MINUTES} minutes, on the device that asked for it. Never give it to anyone.`,
      'If you did not ask for it, someone else can sign in to your Cybond account. Change the password of the Google account or email inbox you sign in with.',
    ),
    idempotencyKey: `code-${id}`,
  }
}

/** Sent before the reset starts: it only starts once this is on its way. */
export function warningEmail(
  { email, timeZone }: Addressee,
  id: string,
  readyAt: Date,
  cancelUrl: string,
): Email {
  return {
    to: email,
    subject: 'Your Cybond second step is being reset',
    text: text(
      'Someone signed in to your Cybond account and asked to reset its second step, because they no longer have your passkey, authenticator app or recovery codes.',
      `If this was you, come back in ${RESET_WAIT_HOURS} hours, on ${whenFrom(readyAt, timeZone)}. Sign in and finish it within ${RESET_FINISH_DAYS} days. Finishing signs every device out and disconnects your calendars and connected apps. Your events, goals and history stay.`,
      `If this was not you, cancel it now:\n${cancelUrl}`,
      'Then change the password of the Google account or email inbox you sign in with.',
    ),
    idempotencyKey: `reset-warning-${id}`,
  }
}

export function cancelledEmail(to: string, id: string, by: CancelledBy): Email {
  const how =
    by === 'link'
      ? 'with the link we emailed you'
      : `${by.signingIn ? 'by someone signing in with your second step' : 'from a signed-in device'}${by.device === null ? '' : `: ${by.device}`}`
  return {
    to,
    subject: 'Your Cybond reset was cancelled',
    text: text(
      `The reset of your second step was cancelled ${how}. Nothing about your account has changed.`,
      'If you did not cancel it, someone else may be using one of your devices. Start the reset again, and sign that device out once you are in.',
    ),
    idempotencyKey: `reset-cancelled-${id}`,
  }
}

export function finishedEmail(to: string, id: string): Email {
  return {
    to,
    subject: 'Your Cybond second step was reset',
    text: text(
      'Your passkeys, authenticator app and recovery codes were removed. Every device was signed out, and your calendars and connected apps were disconnected.',
      'Sign in to set up a new second step, then connect your calendars again in Settings.',
      'If this was not you, write to hello@crawfordyoung.dev straight away.',
    ),
    idempotencyKey: `reset-finished-${id}`,
  }
}

/** The same news on a phone: whichever device sees it first can cancel, unless devices are locked out. */
export function resetPush({ readyAt, deviceCancelAllowed }: Reset, timeZone: string): PushWords {
  return {
    title: 'Your second step is being reset',
    body: `Not you? ${deviceCancelAllowed ? 'Open Cybond and cancel' : 'Cancel with the link we emailed you, or by signing in again,'} before ${when(readyAt, timeZone)}.`,
    url: '/settings/security',
  }
}

interface PushWords {
  readonly title: string
  readonly body: string
  readonly url: string
}
