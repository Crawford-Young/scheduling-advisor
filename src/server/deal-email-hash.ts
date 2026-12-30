import 'server-only'
import { createHmac } from 'node:crypto'
import { env } from '@/env'
import { ticketKey } from '@/server/signed-ticket'

// How a sign-in email is written down once its account is gone, for one signup
// deal per sign-in email (cybond-specs#21): HMAC-SHA256 under a key derived from
// AUTH_SECRET. A plain server-only module; the hash never leaves the server.
// Another AUTH_SECRET, label or canonical form gives another hash, so the rows
// already kept stop matching (docs/agents/promotions.md).

const KEY_LABEL = 'cybond deal email v1'
const GMAIL = 'gmail.com'
const GMAIL_DOMAINS: readonly string[] = [GMAIL, 'googlemail.com']

/**
 * One text for one mailbox: trimmed, lower case. At Gmail dots, a `+` part and
 * the googlemail.com name don't change the mailbox, so they go; at any other
 * domain they can be someone else's, so they stay.
 */
function canonicalEmail(email: string): string {
  const text = email.trim().toLowerCase()
  const at = text.lastIndexOf('@')
  if (!GMAIL_DOMAINS.includes(text.slice(at + 1))) return text
  const name = text.slice(0, at).replace(/\+.*$/, '').replaceAll('.', '')
  return `${name}@${GMAIL}`
}

/** The keyed hash of a sign-in email, in lower case hex. */
export function dealEmailHash(email: string): string {
  return createHmac('sha256', ticketKey(env.AUTH_SECRET, KEY_LABEL))
    .update(canonicalEmail(email))
    .digest('hex')
}
