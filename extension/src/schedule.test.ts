import { describe, expect, it } from 'vitest'
import type { BlockedSites } from '@/lib/site-blocking'
import { at, listOf, windowOf } from './test-support/lists'
import { blockingRule, nextEdge, pauseActive, siteStatus } from './schedule'

const NOW = at('10:00')
const list = (titles: readonly string[], ...windows: BlockedSites['windows'][number][]) =>
  listOf([{ domain: 'video.example', titles }], windows)
const status = (sites: BlockedSites, now: number = NOW) => siteStatus(sites, sites.rules[0]!, now)

describe('siteStatus', () => {
  it('is always blocked without a title, whatever is on the calendar', () => {
    expect(status(list([], windowOf('09:00', '11:00', 'Puzzles')))).toEqual({ kind: 'always' })
  })

  it('names the next window that opens the site', () => {
    const sites = list(
      ['Puzzles', 'Gym'],
      windowOf('10:30', '11:00', 'Lunch'),
      windowOf('14:00', '15:00', 'Gym'),
      windowOf('12:00', '13:00', 'Puzzles'),
    )
    expect(status(sites)).toEqual({ kind: 'waiting', opensAt: at('12:00'), title: 'Puzzles' })
  })

  it('compares titles as the app does: case and outer spaces aside', () => {
    expect(status(list([' puzzles '], windowOf('09:00', '11:00', 'PUZZLES')))).toEqual({
      kind: 'open',
      until: at('11:00'),
    })
    expect(status(list(['Puzzle'], windowOf('09:00', '11:00', 'Puzzles')))).toEqual({
      kind: 'closed',
    })
  })

  it('is open from the first moment of a window and blocked from its last', () => {
    const sites = list(['Gym'], windowOf('10:00', '11:00', 'Gym'))
    expect(status(sites, at('10:00') - 1).kind).toBe('waiting')
    expect(status(sites, at('10:00')).kind).toBe('open')
    expect(status(sites, at('11:00') - 1).kind).toBe('open')
    expect(status(sites, at('11:00')).kind).toBe('closed')
  })

  it('stays open across windows that overlap or touch, in any order', () => {
    const sites = list(
      ['Gym', 'Lunch', 'Puzzles'],
      windowOf('11:00', '11:30', 'Puzzles'),
      windowOf('09:00', '10:30', 'Gym'),
      windowOf('10:15', '11:00', 'Lunch'),
      windowOf('11:45', '12:00', 'Gym'),
    )
    expect(status(sites)).toEqual({ kind: 'open', until: at('11:30') })
  })

  it('ignores a window that ends before it starts', () => {
    expect(status(list(['Gym'], windowOf('12:00', '11:00', 'Gym')))).toEqual({ kind: 'closed' })
  })
})

describe('nextEdge', () => {
  it('is the next start or end of any window, or null when none is ahead', () => {
    const sites = list(
      ['Gym'],
      windowOf('09:00', '10:30', 'Gym'),
      windowOf('10:20', '12:00', 'Lunch'),
    )
    expect(nextEdge(sites, NOW)).toBe(at('10:20'))
    expect(nextEdge(sites, at('10:20'))).toBe(at('10:30'))
    expect(nextEdge(sites, at('12:00'))).toBeNull()
  })
})

describe('blockingRule', () => {
  const sites = listOf([
    { domain: 'example.com', titles: [] },
    { domain: 'docs.example.com', titles: ['Work'] },
  ])

  it('finds the most specific listed site that covers a host', () => {
    expect(blockingRule(sites, 'example.com')?.domain).toBe('example.com')
    expect(blockingRule(sites, 'www.example.com')?.domain).toBe('example.com')
    expect(blockingRule(sites, 'a.docs.example.com')?.domain).toBe('docs.example.com')
  })

  it('never matches by the end of a name alone', () => {
    expect(blockingRule(sites, 'notexample.com')).toBeUndefined()
  })
})

describe('pauseActive', () => {
  it('ends on its own, and an end further off than a pause can last counts as none', () => {
    expect(pauseActive(at('10:15'), NOW)).toBe(true)
    expect(pauseActive(at('10:15'), at('10:15'))).toBe(false)
    expect(pauseActive(at('10:16'), NOW)).toBe(false)
    expect(pauseActive(null, NOW)).toBe(false)
  })
})
