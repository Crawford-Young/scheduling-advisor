// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daily clean-up (design §3): the job calls the store's one-statement sweep,
// then the one for the deals kept of deleted accounts, logs the counts and hands
// them back for the cron route's answer. The
// schedule itself lives in vercel.json (src/vercel-config.test.ts).

const sweep = vi.hoisted(() => vi.fn())
const sweepKeptGrants = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ info: vi.fn() }))

vi.mock('@/server/oauth/store', () => ({ sweep }))
vi.mock('@/server/cron/kept-grants', () => ({ sweepKeptGrants }))
vi.mock('@/lib/logger', () => ({ logger }))

import { runOAuthSweep } from './oauth-sweep'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('runOAuthSweep', () => {
  it('runs each sweep once, logs the counts and returns them', async () => {
    const swept = { codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5 }
    const counts = { ...swept, keptGrants: 6 }
    sweep.mockResolvedValueOnce(swept)
    sweepKeptGrants.mockResolvedValueOnce(6)
    await expect(runOAuthSweep()).resolves.toEqual(counts)
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(sweepKeptGrants).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith({ counts }, 'Swept expired rows')
  })

  it.each([
    ['store', sweep],
    ['kept grants', sweepKeptGrants],
  ])('lets a failed %s sweep throw so the cron route reports it', async (_, failing) => {
    failing.mockRejectedValueOnce(new Error('db down'))
    await expect(runOAuthSweep()).rejects.toThrow('db down')
    expect(logger.info).not.toHaveBeenCalled()
  })
})
