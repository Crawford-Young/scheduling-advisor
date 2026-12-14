import { describe, expect, it } from 'vitest'
import robots from '@/app/robots'

describe('robots', () => {
  it('keeps every signed-in surface out of the crawl, goals included (cybond-specs#39)', () => {
    const [rule] = [robots().rules].flat()
    expect(rule?.disallow).toEqual(expect.arrayContaining(['/goals', '/me', '/events', '/u/']))
  })

  it('keeps the daily check-in page out of the crawl (#804)', () => {
    const [rule] = [robots().rules].flat()
    expect(rule?.disallow).toEqual(expect.arrayContaining(['/check-in']))
  })

  it('keeps the templates page out of the crawl (#828)', () => {
    const [rule] = [robots().rules].flat()
    expect(rule?.disallow).toEqual(expect.arrayContaining(['/templates']))
  })

  it('keeps the OAuth authorize and consent pages out of the crawl (cybond-specs#37)', () => {
    const [rule] = [robots().rules].flat()
    expect(rule?.disallow).toEqual(expect.arrayContaining(['/oauth/']))
  })
})
