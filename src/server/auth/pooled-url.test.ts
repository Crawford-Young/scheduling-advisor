import { describe, expect, it } from 'vitest'
import { pooledUrl } from './pooled-url'

const TAIL = 'eu-west-2.aws.neon.tech/app?sslmode=verify-full'

describe('pooledUrl', () => {
  it("sends a Neon address through Neon's pooler, checking its certificate", () => {
    expect(
      pooledUrl('postgresql://u:p%40ss@ep-cool-name-1.eu-west-2.aws.neon.tech/app?sslmode=require'),
    ).toBe(`postgresql://u:p%40ss@ep-cool-name-1-pooler.${TAIL}`)
  })

  it('keeps an address that is already pooled', () => {
    const pooled = `postgresql://u:p@ep-cool-name-1-pooler.${TAIL}`
    expect(pooledUrl(pooled)).toBe(pooled)
  })

  it.each([
    'postgresql://postgres@127.0.0.1:54321/cybond_e2e',
    'postgresql://u:p@ep-x.neon.tech.example.com/app?sslmode=require',
    'postgresql://u:p@ep-x.neon-e2e.invalid/app',
  ])('leaves any other address alone: %s', (url) => {
    expect(pooledUrl(url)).toBe(url)
  })
})
