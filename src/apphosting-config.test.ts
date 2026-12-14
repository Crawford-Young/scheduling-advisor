// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SITE_URL } from '@/lib/site-routes'

// apphosting.yaml (#833) read as text: the origin-bearing plain values must be the canonical origin.

const CONFIG = readFileSync(resolve(process.cwd(), 'apphosting.yaml'), 'utf8')

/** The `value:` of an uncommented `- variable: <name>` entry, or undefined. */
function plainValue(name: string): string | undefined {
  return new RegExp(`^  - variable: ${name}\\n    value: (\\S+)$`, 'm').exec(CONFIG)?.[1]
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
