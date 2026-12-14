// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { SECRET_BUNDLE_KEYS, unpackSecretBundle } from '@/lib/secret-bundle'

// APP_SECRETS (#833): one Secret Manager secret holding a JSON object of the
// app's secrets, unpacked into the environment at boot.

const SENTINEL = 'sk-sentinel-value-never-in-an-error'

function bundle(entries: Record<string, unknown>): string {
  return JSON.stringify(entries)
}

/** A stand-alone environment; NodeJS.ProcessEnv's NODE_ENV is not needed here. */
function envOf(entries: Record<string, string>): NodeJS.ProcessEnv {
  return { ...entries } as NodeJS.ProcessEnv
}

/** The thrown Error, so a test can check what its message leaves out. */
function thrown(target: NodeJS.ProcessEnv): Error {
  try {
    unpackSecretBundle(target)
  } catch (error) {
    return error as Error
  }
  throw new Error('expected unpackSecretBundle to throw')
}

describe('SECRET_BUNDLE_KEYS', () => {
  it('allows the ten required secrets, nine server values and three optional secrets', () => {
    expect([...SECRET_BUNDLE_KEYS].sort()).toEqual(
      [
        'DATABASE_URL',
        'AUTH_SECRET',
        'AUTH_GOOGLE_SECRET',
        'TOKEN_ENC_KEY',
        'UPSTASH_REDIS_REST_TOKEN',
        'VAPID_PRIVATE_KEY',
        'ANTHROPIC_API_KEY',
        'STRIPE_SECRET_KEY',
        'STRIPE_WEBHOOK_SECRET',
        'CRON_SECRET',
        'AUTH_GOOGLE_ID',
        'UPSTASH_REDIS_REST_URL',
        'VAPID_EMAIL',
        'STRIPE_PRICE_ID_STARTER',
        'STRIPE_PRICE_ID_GROWTH',
        'STRIPE_PRICE_ID_PRO',
        'STRIPE_PACK_PRICE_ID_SMALL',
        'STRIPE_PACK_PRICE_ID_MEDIUM',
        'STRIPE_PACK_PRICE_ID_LARGE',
        'COMPED_EMAILS',
        'FEEDBACK_GITHUB_APP_PRIVATE_KEY',
        'FEEDBACK_ADMIN_EMAILS',
      ].sort(),
    )
  })
})

describe('unpackSecretBundle: nothing to unpack', () => {
  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['whitespace', ' \n\t '],
  ])('leaves the environment alone when APP_SECRETS is %s', (_label, value) => {
    const target = envOf({ AUTH_SECRET: 'kept' })
    if (value !== undefined) target.APP_SECRETS = value
    unpackSecretBundle(target)
    expect(target).toEqual(
      value === undefined ? { AUTH_SECRET: 'kept' } : { AUTH_SECRET: 'kept', APP_SECRETS: value },
    )
  })

  it('reads process.env when no target is given', () => {
    const before = process.env.APP_SECRETS
    delete process.env.APP_SECRETS
    try {
      expect(() => unpackSecretBundle()).not.toThrow()
      expect(process.env.APP_SECRETS).toBeUndefined()
    } finally {
      if (before !== undefined) process.env.APP_SECRETS = before
    }
  })
})

describe('unpackSecretBundle: a valid bundle', () => {
  it('copies every key into the environment and removes the blob', () => {
    const target = envOf({
      APP_SECRETS: bundle({
        AUTH_SECRET: 'a'.repeat(32),
        CRON_SECRET: 'cron',
        COMPED_EMAILS: 'x@y.z',
      }),
      NODE_ENV: 'production',
    })
    unpackSecretBundle(target)
    expect(target).toEqual({
      AUTH_SECRET: 'a'.repeat(32),
      CRON_SECRET: 'cron',
      COMPED_EMAILS: 'x@y.z',
      NODE_ENV: 'production',
    })
    expect('APP_SECRETS' in target).toBe(false)
  })

  it('is a no-op on a second call', () => {
    const target = envOf({ APP_SECRETS: bundle({ DATABASE_URL: 'postgresql://h/db' }) })
    unpackSecretBundle(target)
    expect(() => unpackSecretBundle(target)).not.toThrow()
    expect(target).toEqual({ DATABASE_URL: 'postgresql://h/db' })
  })

  it('accepts every allowed key at once', () => {
    const entries = Object.fromEntries(SECRET_BUNDLE_KEYS.map((key) => [key, `v-${key}`]))
    const target = envOf({ APP_SECRETS: bundle(entries) })
    unpackSecretBundle(target)
    expect(target).toEqual(entries)
  })

  it('accepts an empty object and still removes the blob', () => {
    const target = envOf({ APP_SECRETS: '{}' })
    unpackSecretBundle(target)
    expect(target).toEqual({})
  })

  it('fills a key that is present in the environment but empty', () => {
    const target = envOf({
      APP_SECRETS: bundle({ CRON_SECRET: 'cron' }),
      CRON_SECRET: '',
    })
    unpackSecretBundle(target)
    expect(target).toEqual({ CRON_SECRET: 'cron' })
  })

  it('logs nothing', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    )
    try {
      unpackSecretBundle(envOf({ APP_SECRETS: bundle({ AUTH_SECRET: SENTINEL }) }))
      thrown(envOf({ APP_SECRETS: bundle({ AUTH_SECRET: SENTINEL }), AUTH_SECRET: 'x' }))
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

describe('unpackSecretBundle: a bundle it refuses', () => {
  it('refuses input that is not JSON without quoting the input or the parser', () => {
    const target = envOf({ APP_SECRETS: `{"AUTH_SECRET": "${SENTINEL}"` })
    const error = thrown(target)
    expect(error.message).toBe('APP_SECRETS is not valid JSON')
    expect(error.cause).toBeUndefined()
    expect(target.AUTH_SECRET).toBeUndefined()
  })

  it.each([
    ['an array', `["${SENTINEL}"]`],
    ['null', 'null'],
    ['a string', `"${SENTINEL}"`],
    ['a number', '42'],
    ['a boolean', 'true'],
  ])('refuses %s', (_label, raw) => {
    const error = thrown(envOf({ APP_SECRETS: raw }))
    expect(error.message).toBe('APP_SECRETS must be a JSON object')
    expect(error.message).not.toContain(SENTINEL)
  })

  it('refuses an unknown key, naming it', () => {
    const target = envOf({
      APP_SECRETS: bundle({ AUTH_SECRET: SENTINEL, DATABSE_URL: SENTINEL }),
    })
    const error = thrown(target)
    expect(error.message).toBe('APP_SECRETS has a key outside SECRET_BUNDLE_KEYS: DATABSE_URL')
    expect(error.message).not.toContain(SENTINEL)
    expect(target.AUTH_SECRET).toBeUndefined()
    expect(target.APP_SECRETS).toBeDefined()
  })

  it.each([
    ['lower case', 'sk-ant-api03-abc'],
    ['an inherited name', '__proto__'],
    ['empty', ''],
  ])(
    'refuses an unknown key that is not an env var name (%s) without echoing it',
    (_label, key) => {
      const raw = key === '__proto__' ? `{"__proto__": "x"}` : bundle({ [key]: 'x' })
      const error = thrown(envOf({ APP_SECRETS: raw }))
      expect(error.message).toBe(
        'APP_SECRETS has a key outside SECRET_BUNDLE_KEYS that is not an environment variable name',
      )
    },
  )

  it.each([
    ['an empty string', ''],
    ['a number', 42],
    ['null', null],
    ['an object', { nested: SENTINEL }],
    ['an array', [SENTINEL]],
  ])('refuses a value that is %s', (_label, value) => {
    const error = thrown(envOf({ APP_SECRETS: bundle({ STRIPE_SECRET_KEY: value }) }))
    expect(error.message).toBe('APP_SECRETS.STRIPE_SECRET_KEY must be a non-empty string')
    expect(error.message).not.toContain(SENTINEL)
  })

  it('refuses a key also set in the environment, naming only the key', () => {
    const target = envOf({
      APP_SECRETS: bundle({ ANTHROPIC_API_KEY: SENTINEL, CRON_SECRET: 'cron' }),
      ANTHROPIC_API_KEY: 'already-set',
    })
    const error = thrown(target)
    expect(error.message).toBe('ANTHROPIC_API_KEY is set both in APP_SECRETS and on its own')
    expect(error.message).not.toContain(SENTINEL)
    expect(error.message).not.toContain('already-set')
    expect(target.ANTHROPIC_API_KEY).toBe('already-set')
    expect(target.CRON_SECRET).toBeUndefined()
  })
})
