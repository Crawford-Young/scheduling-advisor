// @vitest-environment node
// t3-env validates server variables only on the server (no `window`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A complete, valid server + client environment; each test changes one value.
const VALID_ENV: Readonly<Record<string, string>> = {
  DATABASE_URL: 'postgresql://user:pass@db.example.test/app',
  AUTH_SECRET: 'a-test-secret-that-is-at-least-32-characters',
  AUTH_GOOGLE_ID: 'google-id',
  AUTH_GOOGLE_SECRET: 'google-secret',
  TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
  UPSTASH_REDIS_REST_URL: 'https://redis.example.test',
  UPSTASH_REDIS_REST_TOKEN: 'token',
  VAPID_PRIVATE_KEY: 'vapid-private',
  VAPID_EMAIL: 'ops@example.test',
  ANTHROPIC_API_KEY: 'anthropic-key',
  STRIPE_SECRET_KEY: 'sk_test',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STRIPE_PRICE_ID_STARTER: 'price_starter',
  STRIPE_PRICE_ID_GROWTH: 'price_growth',
  STRIPE_PRICE_ID_PRO: 'price_pro',
  STRIPE_PACK_PRICE_ID_SMALL: 'price_small',
  STRIPE_PACK_PRICE_ID_MEDIUM: 'price_medium',
  STRIPE_PACK_PRICE_ID_LARGE: 'price_large',
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'vapid-public',
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
}

async function loadEnv(overrides: Readonly<Record<string, string>>): Promise<unknown> {
  for (const [name, value] of Object.entries({ ...VALID_ENV, ...overrides })) {
    vi.stubEnv(name, value)
  }
  vi.resetModules()
  return (await import('@/env')).env
}

describe('env TOKEN_ENC_KEY at boot (#190)', () => {
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // t3-env reports the failing variables on console.error before it throws.
    consoleError = vi.spyOn(globalThis.console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('boots with a key that decodes to 32 bytes', async () => {
    await expect(loadEnv({})).resolves.toBeDefined()
  })

  it('refuses to boot with a key of the wrong length', async () => {
    await expect(
      loadEnv({ TOKEN_ENC_KEY: Buffer.alloc(16, 7).toString('base64') }),
    ).rejects.toThrow('Invalid environment variables')
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('Invalid environment variables'),
      expect.arrayContaining([
        expect.objectContaining({
          path: ['TOKEN_ENC_KEY'],
          message: 'TOKEN_ENC_KEY must decode to 32 bytes',
        }),
      ]),
    )
  })
})

describe('env host-neutral variables (#833)', () => {
  beforeEach(() => {
    vi.spyOn(globalThis.console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('defaults TRUSTED_PROXY_HOPS to one hop and reads it as a number', async () => {
    await expect(loadEnv({})).resolves.toMatchObject({ TRUSTED_PROXY_HOPS: 1 })
    await expect(loadEnv({ TRUSTED_PROXY_HOPS: '0' })).resolves.toMatchObject({
      TRUSTED_PROXY_HOPS: 0,
    })
  })

  it('refuses to boot with TRUSTED_PROXY_HOPS outside 0 to 5', async () => {
    await expect(loadEnv({ TRUSTED_PROXY_HOPS: '6' })).rejects.toThrow(
      'Invalid environment variables',
    )
    await expect(loadEnv({ TRUSTED_PROXY_HOPS: 'one' })).rejects.toThrow(
      'Invalid environment variables',
    )
  })

  it('reads an optional APP_COMMIT_SHA for feedback reports', async () => {
    await expect(loadEnv({})).resolves.toMatchObject({ APP_COMMIT_SHA: undefined })
    await expect(loadEnv({ APP_COMMIT_SHA: 'abc123' })).resolves.toMatchObject({
      APP_COMMIT_SHA: 'abc123',
    })
  })
})

describe('env VAPID_EMAIL normalising', () => {
  beforeEach(() => {
    vi.spyOn(globalThis.console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  async function parsed(value: string): Promise<unknown> {
    return ((await loadEnv({ VAPID_EMAIL: value })) as { VAPID_EMAIL: string }).VAPID_EMAIL
  }

  it.each([
    ['a bare address', 'ops@example.test'],
    ['a padded address', '  ops@example.test \n'],
    ['a mailto: address', 'mailto:ops@example.test'],
    ['an upper-case MAILTO: address', 'MAILTO:ops@example.test'],
    ['a padded mailto: address', ' mailto:ops@example.test '],
  ])('parses %s to the bare address', async (_label, value) => {
    await expect(parsed(value)).resolves.toBe('ops@example.test')
  })

  it('strips only one leading mailto:', async () => {
    await expect(loadEnv({ VAPID_EMAIL: 'mailto:mailto:ops@example.test' })).rejects.toThrow(
      'Invalid environment variables',
    )
  })

  it('still refuses a value that is not an address after normalising', async () => {
    await expect(loadEnv({ VAPID_EMAIL: ' mailto: not-an-email ' })).rejects.toThrow(
      'Invalid environment variables',
    )
  })

  it.each(['a@example.test,b@example.test', 'mailto:a@example.test,b@example.test'])(
    'refuses a comma in %s with a single-address message',
    async (value) => {
      const consoleError = vi.spyOn(globalThis.console, 'error')
      await expect(loadEnv({ VAPID_EMAIL: value })).rejects.toThrow('Invalid environment variables')
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('Invalid environment variables'),
        expect.arrayContaining([
          expect.objectContaining({
            path: ['VAPID_EMAIL'],
            message: 'VAPID_EMAIL must be a single email address',
          }),
        ]),
      )
    },
  )
})
