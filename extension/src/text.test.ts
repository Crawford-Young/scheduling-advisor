import { describe, expect, it } from 'vitest'
import type { Problem, SiteView, Snapshot } from './messages'
import { at } from './test-support/lists'
import {
  blockedText,
  checkedText,
  createClock,
  pauseText,
  noticeText,
  siteStateText,
  signInText,
  titlesText,
} from './text'

const NOW = at('10:00')
const DAY_MS = 86_400_000
const clock = createClock('en-GB', 'UTC')

const site = (status: SiteView['status'], titles: readonly string[] = ['Puzzles']): SiteView => ({
  domain: 'video.example',
  titles,
  status,
  allowed: true,
})
const snapshot = (view: SiteView, more: Partial<Snapshot> = {}): Snapshot => ({
  account: 'signedIn',
  sites: [view],
  checkedAt: at('09:55'),
  problem: null,
  pausedUntil: null,
  changesAt: null,
  held: false,
  ...more,
})
const waiting = (opensAt: number) => site({ kind: 'waiting', opensAt, title: 'Puzzles' })
const text = (view: SiteView, more?: Partial<Snapshot>) =>
  blockedText(snapshot(view, more), 'video.example', NOW, clock)

describe('the clock', () => {
  it('names the time, and the day when it is another one', () => {
    expect(clock.when(at('14:05'), NOW)).toBe('14:05')
    expect(clock.when(at('09:00') + DAY_MS, NOW)).toBe('tomorrow at 09:00')
    expect(clock.when(at('09:00') - DAY_MS, NOW)).toBe('Mon 9 Mar, 09:00')
  })

  it.each([
    // The clocks go forward on the 8th: that day has 23 hours.
    ['2026-03-07T23:30:00-05:00', '2026-03-08T12:00:00-04:00', 'tomorrow at 12:00'],
    ['2026-03-07T23:30:00-05:00', '2026-03-09T00:15:00-04:00', 'Mon 9 Mar, 00:15'],
    // And back on 1 November: 25 hours.
    ['2026-11-01T00:30:00-04:00', '2026-11-02T08:00:00-05:00', 'tomorrow at 08:00'],
    ['2026-11-01T00:30:00-04:00', '2026-11-01T23:45:00-05:00', '23:45'],
    ['2026-12-31T20:00:00-05:00', '2027-01-01T09:00:00-05:00', 'tomorrow at 09:00'],
  ])('goes by the calendar day across a clock change (%s, %s)', (now, moment, words) => {
    const local = createClock('en-GB', 'America/New_York')
    expect(local.when(Date.parse(moment), Date.parse(now))).toBe(words)
  })

  it("follows the reader's own locale and time zone", () => {
    expect(createClock('en-US', 'America/New_York').when(at('17:05'), NOW)).toMatch(/^1:05\sPM$/)
    expect(createClock().when(NOW, NOW)).toBe(
      new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(NOW),
    )
  })
})

describe('the blocked page', () => {
  it('says when the site opens, and during what', () => {
    expect(text(waiting(at('14:00')))).toEqual({
      title: 'video.example is blocked',
      state: 'Blocked until 14:00 (next: Puzzles)',
      open: false,
      pause: false,
    })
    expect(text(waiting(at('09:00') + DAY_MS)).state).toBe(
      'Blocked until tomorrow at 09:00 (next: Puzzles)',
    )
  })

  it('says that nothing opens the site in the next 24 hours', () => {
    expect(text(site({ kind: 'closed' })).state).toBe(
      'Nothing on your calendar opens it in the next 24 hours. It opens during: Puzzles',
    )
  })

  it('promises nothing about later events while the list is old', () => {
    expect(text(site({ kind: 'closed' }), { problem: 'offline' }).state).toBe(
      'No later opening time is known. It opens during: Puzzles',
    )
  })

  it('says that a site without titles is always blocked', () => {
    expect(text(site({ kind: 'always' }, [])).state).toBe('Always blocked: no event opens it.')
  })

  it('offers the way in while the site is open', () => {
    expect(text(site({ kind: 'open', until: at('11:00') }), { problem: 'offline' })).toEqual({
      title: 'video.example is open',
      state: 'Open until 11:00',
      open: true,
      pause: false,
    })
  })

  it('offers a pause while no new list comes, and the way in during one', () => {
    expect(text(site({ kind: 'always' }, []), { problem: 'server' }).pause).toBe(true)
    expect(
      text(site({ kind: 'always' }, []), { problem: 'server', pausedUntil: at('10:15') }),
    ).toEqual({
      title: 'video.example is open',
      state: 'All blocking is paused until 10:15',
      open: true,
      pause: false,
    })
  })

  it('offers no way into a site that is not on the list', () => {
    const other = blockedText(snapshot(waiting(at('14:00'))), 'other.example', NOW, clock)
    expect(other).toEqual({
      title: 'This site is not blocked',
      state: 'It is not on your list of blocked sites.',
      open: false,
      pause: false,
    })
  })
})

describe('the options page', () => {
  it.each([
    [waiting(at('14:00')), 'Blocked until 14:00 (next: Puzzles)'],
    [site({ kind: 'open', until: at('11:00') }), 'Open until 11:00'],
    [site({ kind: 'closed' }), 'Blocked'],
    [site({ kind: 'always' }, []), 'Always blocked'],
  ])('sums a site up in a line', (view, line) => {
    expect(siteStateText(view, NOW, clock)).toBe(line)
  })

  it('lists the titles that open a site', () => {
    expect(titlesText(['Puzzles', 'Gym'])).toBe('Opens during: Puzzles, Gym')
    expect(titlesText([])).toBe('')
  })
})

describe('how old the list is', () => {
  it('says when it was last read', () => {
    expect(checkedText({ checkedAt: at('09:55'), held: false }, NOW, clock)).toBe(
      'Last checked 09:55',
    )
    expect(checkedText({ checkedAt: null, held: false }, NOW, clock)).toBe('Not checked yet')
  })

  it.each([
    ['signIn', /sign in again/i],
    ['plan', /plan/],
    ['busy', /busy/],
    ['server', /fault/],
    ['offline', /reached/],
    ['access', /site access/],
  ] as const)('says why it is not newer (%s)', (problem: Problem, words) => {
    expect(noticeText({ problem, held: false })).toMatch(words)
    expect(noticeText({ problem, held: true })).toMatch(words)
  })

  it('has nothing to explain when there is no problem', () => {
    expect(noticeText({ problem: null, held: false })).toBe('')
    expect(noticeText({ problem: null, held: true })).toMatch(/cannot be read/)
    expect(pauseText(null, NOW, clock)).toBe('')
    expect(pauseText(at('10:15'), NOW, clock)).toBe('All blocking is paused until 10:15')
  })
})

describe('how a sign-in went', () => {
  it.each([
    ['unfinished', /not finished/],
    ['plan', /plan is not active/],
    ['busy', /busy/],
    ['server', /fault/],
    ['signIn', /fault/],
    ['offline', /could not be reached/],
    ['access', /site access/],
  ] as const)('says what stopped it (%s)', (result, words) => {
    expect(signInText(result)).toMatch(words)
  })

  it('says nothing more once it worked', () => {
    expect(signInText('done')).toBe('')
  })
})
