// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

const { unpackSecretBundle } = vi.hoisted(() => ({ unpackSecretBundle: vi.fn() }))
vi.mock('@/lib/secret-bundle', () => ({ unpackSecretBundle }))

import { register } from '@/instrumentation'

// register() runs once per server instance before any request (#833), so the
// APP_SECRETS bundle is in process.env before a module reads it per request.

afterEach(() => {
  vi.unstubAllEnvs()
  unpackSecretBundle.mockReset()
})

describe('instrumentation register', () => {
  it('unpacks the secret bundle into process.env on the Node.js runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await register()
    expect(unpackSecretBundle).toHaveBeenCalledTimes(1)
    expect(unpackSecretBundle).toHaveBeenCalledWith()
  })

  it.each([['edge'], [''], [undefined]])('does nothing on runtime %s', async (runtime) => {
    vi.stubEnv('NEXT_RUNTIME', runtime)
    await register()
    expect(unpackSecretBundle).not.toHaveBeenCalled()
  })
})
