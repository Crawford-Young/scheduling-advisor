import { describe, expect, it } from 'vitest'
import robots from '@/app/robots'

describe('robots', () => {
  it('keeps every signed-in surface out of the crawl, goals included (cybond-specs#39)', () => {
    const [rule] = [robots().rules].flat()
    expect(rule?.disallow).toEqual(expect.arrayContaining(['/goals', '/me', '/events', '/u/']))
  })
})
