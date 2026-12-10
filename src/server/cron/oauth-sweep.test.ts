// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daily OAuth clean-up (design §3): the job calls the store's one-statement
// sweep, logs its counts and hands them back for the cron route's answer. The
// schedule itself lives in vercel.json (src/vercel-config.test.ts).

const sweep = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ info: vi.fn() }))

vi.mock('@/server/oauth/store', () => ({ sweep }))
vi.mock('@/lib/logger', () => ({ logger }))

import { runOAuthSweep } from './oauth-sweep'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('runOAuthSweep', () => {
  it('runs the store sweep once, logs its counts and returns them', async () => {
    const counts = { codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5 }
    sweep.mockResolvedValueOnce(counts)
    await expect(runOAuthSweep()).resolves.toEqual(counts)
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith({ counts }, 'Swept expired OAuth rows')
  })

  it('lets a failed sweep throw so the cron route reports it', async () => {
    sweep.mockRejectedValueOnce(new Error('db down'))
    await expect(runOAuthSweep()).rejects.toThrow('db down')
    expect(logger.info).not.toHaveBeenCalled()
  })
})
