import 'server-only'
import { timingSafeEqual } from 'node:crypto'
import { reportError } from '@/lib/report-error'

// The gate in front of every scheduled route (#405, docs/agents/hosting-and-errors.md):
// the reminder sender's is for a scheduler outside Vercel, the rest are Vercel Cron's.
// A plain server-only module, never 'use server'. The caller sends
// `Authorization: Bearer <CRON_SECRET>`; the route runs its job only on that
// exact header. No secret configured fails CLOSED. Neither the secret nor the
// header is ever logged or echoed back.

const NO_STORE = { 'Cache-Control': 'no-store' } as const
const HTTP_UNAUTHORIZED = 401
const HTTP_JOB_FAILED = 500
const HTTP_NOT_CONFIGURED = 503

/** A cron job: does its work and returns what it counted, nothing else. */
export type CronJob<T extends Record<keyof T, number>> = () => Promise<T>

/**
 * True only when `header` is exactly `Bearer <secret>` and the secret is set.
 * Compared in constant time on equal-length byte buffers; a length mismatch is
 * a refusal, never a throw.
 */
export function isCronAuthorized(header: string | null, secret: string | undefined): boolean {
  if (!secret || header === null) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const given = Buffer.from(header)
  if (given.length !== expected.length) return false
  return timingSafeEqual(given, expected)
}

function json(body: object, status?: number): Response {
  return Response.json(body, { status, headers: NO_STORE })
}

/** Runs `job` behind the CRON_SECRET bearer and answers its counts as JSON. */
export async function handleCronRequest<T extends Record<keyof T, number>>(
  request: Request,
  job: CronJob<T>,
): Promise<Response> {
  // Trimmed: a pasted secret with a stray newline would otherwise never match,
  // since header values arrive trimmed, and every run would fail as a 401.
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) return json({ error: 'Cron is not configured' }, HTTP_NOT_CONFIGURED)
  if (!isCronAuthorized(request.headers.get('authorization'), secret)) {
    return json({ error: 'Unauthorized' }, HTTP_UNAUTHORIZED)
  }
  try {
    return json(await job())
  } catch (error) {
    reportError(error)
    return json({ error: 'Job failed' }, HTTP_JOB_FAILED)
  }
}
