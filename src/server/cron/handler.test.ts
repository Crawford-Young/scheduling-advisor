// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The gate in front of every scheduled job (#405), run by Vercel Cron or by a
// scheduler outside it. The caller sends
// `Authorization: Bearer <CRON_SECRET>`; anything else, or no secret configured
// at all, refuses without running the job. The secret and the header are never
// logged or echoed back.

const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))

import { handleCronRequest, isCronAuthorized } from './handler'

const SECRET = 'a-cron-secret-of-some-length'
const COUNTS = { swept: 3 }

const job = vi.fn(async () => COUNTS)

function request(authorization?: string): Request {
  const headers = authorization === undefined ? undefined : { authorization }
  return new Request('https://example.test/api/cron/job', { headers })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CRON_SECRET', SECRET)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isCronAuthorized', () => {
  it('accepts exactly `Bearer <secret>`', () => {
    expect(isCronAuthorized(`Bearer ${SECRET}`, SECRET)).toBe(true)
  })

  it.each([
    ['no header', null],
    ['an empty header', ''],
    ['the bare secret', SECRET],
    ['another scheme', `Basic ${SECRET}`],
    ['a lower-case scheme', `bearer ${SECRET}`],
    ['a same-length wrong secret', `Bearer ${'x'.repeat(SECRET.length)}`],
    ['a shorter header', `Bearer ${SECRET.slice(1)}`],
    ['a longer header', `Bearer ${SECRET}x`],
  ])('refuses %s without throwing', (_label, header) => {
    expect(isCronAuthorized(header, SECRET)).toBe(false)
  })

  it('refuses a multi-byte header whose character count matches but byte count does not', () => {
    const header = `Bearer ${'é'.repeat(SECRET.length)}`
    expect(header.length).toBe(`Bearer ${SECRET}`.length)
    expect(isCronAuthorized(header, SECRET)).toBe(false)
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('fails closed when the secret is %s, even for a matching-looking header', (_l, secret) => {
    expect(isCronAuthorized('Bearer ', secret)).toBe(false)
    expect(isCronAuthorized('Bearer undefined', secret)).toBe(false)
  })
})

describe('handleCronRequest', () => {
  it('runs the job once on the right bearer and answers its counts, uncached', async () => {
    const response = await handleCronRequest(request(`Bearer ${SECRET}`), job)
    expect(job).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual(COUNTS)
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['only whitespace', ' \n\t '],
  ])('answers 503 and runs nothing when CRON_SECRET is %s', async (_label, secret) => {
    vi.stubEnv('CRON_SECRET', secret)
    const response = await handleCronRequest(request('Bearer '), job)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'Cron is not configured' })
    expect(job).not.toHaveBeenCalled()
  })

  it('trims a pasted secret, so a trailing newline still matches the bearer Vercel sends', async () => {
    vi.stubEnv('CRON_SECRET', `${SECRET}\n`)
    const response = await handleCronRequest(request(`Bearer ${SECRET}`), job)
    expect(response.status).toBe(200)
    expect(job).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a missing header', undefined],
    ['a wrong header', `Bearer ${'x'.repeat(SECRET.length)}`],
    ['a length-mismatched header', `Bearer ${SECRET}-and-more`],
  ])('answers 401 and runs nothing for %s', async (_label, header) => {
    const response = await handleCronRequest(request(header), job)
    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' })
    expect(job).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports a failed job and answers a bare 500 without the secret', async () => {
    const failure = new Error('db down')
    job.mockRejectedValueOnce(failure)
    const response = await handleCronRequest(request(`Bearer ${SECRET}`), job)
    expect(response.status).toBe(500)
    const body = await response.text()
    expect(JSON.parse(body)).toEqual({ error: 'Job failed' })
    expect(body).not.toContain(SECRET)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(failure)
  })
})
