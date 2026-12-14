// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SECRET_BUNDLE_KEYS } from '@/lib/secret-bundle'
import { SITE_URL } from '@/lib/site-routes'

// apphosting.yaml (#833) read as text: the origin-bearing plain values must be the canonical origin,
// and the secrets travel as TWO Secret Manager secrets (APP_SECRETS, the VAPID public key) to stay
// inside its free tier.

const CONFIG = readFileSync(resolve(process.cwd(), 'apphosting.yaml'), 'utf8')
const ENV_SOURCE = readFileSync(resolve(process.cwd(), 'src/env.ts'), 'utf8')

/** The `value:` of an uncommented `- variable: <name>` entry, or undefined. */
function plainValue(name: string): string | undefined {
  return new RegExp(`^  - variable: ${name}\\n    value: (\\S+)$`, 'm').exec(CONFIG)?.[1]
}

/** Every uncommented `- variable:` name. */
function listedVariables(): string[] {
  return [...CONFIG.matchAll(/^ {2}- variable: (\S+)$/gm)].map((match) => match[1] ?? '')
}

/** The keys of one createEnv block (`server` or `client`) in src/env.ts that have no default and are not optional. */
function requiredEnvKeys(block: 'server' | 'client'): string[] {
  const body = new RegExp(`^  ${block}: \\{\\n([\\s\\S]*?)\\n  \\},$`, 'm').exec(ENV_SOURCE)?.[1]
  if (body === undefined) throw new Error(`no ${block} block in src/env.ts`)
  return [...body.matchAll(/^ {4}([A-Z0-9_]+): (.+)$/gm)]
    .filter(([, , schema = '']) => !schema.includes('.optional()') && !schema.includes('.default('))
    .map(([, key = '']) => key)
}

describe('apphosting.yaml origins', () => {
  it('builds Auth.js URLs on the canonical origin', () => {
    expect(plainValue('AUTH_URL')).toBe(SITE_URL)
  })

  it('builds the Stripe return URLs on the canonical origin', () => {
    expect(plainValue('NEXT_PUBLIC_APP_URL')).toBe(SITE_URL)
  })

  it('still trusts the forwarded host, which Auth.js needs off Vercel', () => {
    expect(plainValue('AUTH_TRUST_HOST')).toBe("'true'")
  })
})

describe('apphosting.yaml secrets', () => {
  it('references two secrets: the APP_SECRETS bundle and the public VAPID key', () => {
    expect([...CONFIG.matchAll(/^\s*#?\s*secret: (\S+)$/gm)].map((match) => match[1])).toEqual([
      'app-secrets',
      'vapid-public-key',
    ])
    expect(CONFIG).toMatch(
      /^ {2}- variable: APP_SECRETS\n {4}secret: app-secrets\n {4}availability: \[BUILD, RUNTIME\]$/m,
    )
    // Inlined into the client bundle, so it must be there at build.
    expect(CONFIG).toMatch(
      /^ {2}- variable: NEXT_PUBLIC_VAPID_PUBLIC_KEY\n {4}secret: vapid-public-key\n {4}availability: \[BUILD, RUNTIME\]$/m,
    )
  })

  it('leaves no value for the owner to fill in: environment-specific values live in a secret', () => {
    expect(CONFIG).not.toMatch(/^\s+value:\s*(''|""|'<[^>]*>')?\s*(#.*)?$/m)
  })

  it('lists no bundle key as its own variable, commented out or not', () => {
    for (const key of SECRET_BUNDLE_KEYS) {
      expect(CONFIG, key).not.toMatch(new RegExp(`^\\s*#?\\s*- variable: ${key}$`, 'm'))
    }
  })

  it('supplies every required src/env.ts variable as a listed variable or a bundle key', () => {
    const supplied = new Set<string>([...listedVariables(), ...SECRET_BUNDLE_KEYS])
    const required = [...requiredEnvKeys('server'), ...requiredEnvKeys('client')]
    expect(required).toContain('DATABASE_URL')
    expect(required).toContain('NEXT_PUBLIC_VAPID_PUBLIC_KEY')
    expect(required.filter((key) => !supplied.has(key))).toEqual([])
  })
})

describe('apphosting.yaml runConfig', () => {
  it('caps the backend at three instances', () => {
    expect(CONFIG).toMatch(/^ {2}maxInstances: 3$/m)
  })
})
