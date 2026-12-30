// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daily clean-up (design §3): the job runs the store's one-statement sweep
// and the one for the deals kept of deleted accounts, neither stopping the
// other, logs the counts and hands them back for the cron route's answer. The
// schedule itself lives in vercel.json (src/vercel-config.test.ts).

const sweep = vi.hoisted(() => vi.fn())
const sweepKeptGrants = vi.hoisted(() => vi.fn())
const reportError = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ info: vi.fn() }))

vi.mock('@/server/oauth/store', () => ({ sweep }))
vi.mock('@/server/cron/kept-grants', () => ({ sweepKeptGrants }))
vi.mock('@/lib/report-error', () => ({ reportError }))
vi.mock('@/lib/logger', () => ({ logger }))

import { runOAuthSweep } from './oauth-sweep'

beforeEach(() => {
  vi.clearAllMocks()
})

const SWEPT = { codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5 }
const LOG_TEXT = 'Swept expired rows'

describe('runOAuthSweep', () => {
  it('runs each sweep once, logs what each counted and returns the counts', async () => {
    sweep.mockResolvedValueOnce(SWEPT)
    sweepKeptGrants.mockResolvedValueOnce(6)
    await expect(runOAuthSweep()).resolves.toEqual({ ...SWEPT, keptGrants: 6 })
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(sweepKeptGrants).toHaveBeenCalledTimes(1)
    expect(logger.info.mock.calls).toEqual([
      [{ counts: SWEPT }, LOG_TEXT],
      [{ counts: { keptGrants: 6 } }, LOG_TEXT],
    ])
    expect(reportError).not.toHaveBeenCalled()
  })

  // Rejecting is what makes the cron route report the error and answer 500.
  it('still sweeps and logs the kept grants when the store sweep fails, then rejects', async () => {
    sweep.mockRejectedValueOnce(new Error('store down'))
    sweepKeptGrants.mockResolvedValueOnce(6)
    await expect(runOAuthSweep()).rejects.toThrow('store down')
    expect(logger.info.mock.calls).toEqual([[{ counts: { keptGrants: 6 } }, LOG_TEXT]])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('still sweeps and logs the store when the kept grants fail, then rejects', async () => {
    sweep.mockResolvedValueOnce(SWEPT)
    sweepKeptGrants.mockRejectedValueOnce(new Error('kept down'))
    await expect(runOAuthSweep()).rejects.toThrow('kept down')
    expect(logger.info.mock.calls).toEqual([[{ counts: SWEPT }, LOG_TEXT]])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports the second error itself when both fail, so neither is lost', async () => {
    const kept = new Error('kept down')
    sweep.mockRejectedValueOnce(new Error('store down'))
    sweepKeptGrants.mockRejectedValueOnce(kept)
    await expect(runOAuthSweep()).rejects.toThrow('store down')
    expect(reportError.mock.calls).toEqual([[kept]])
    expect(logger.info).not.toHaveBeenCalled()
  })
})
