import { describe, expect, it } from 'vitest'
import {
  DEFAULT_USERNAME_SUFFIX_MAX,
  DEFAULT_USERNAME_SUFFIX_MIN,
  defaultUsernameBase,
  defaultUsernameCandidate,
} from '@/lib/default-username'
import { isReservedUsername, USERNAME_MAX, usernameSchema } from '@/lib/schemas/username'

// cybond-specs#15: every new user gets a generated `<first name>_<4 digits>`
// username. The separator is `_`, not the `-` the spec sketched, because
// usernameSchema only allows [a-z0-9_].

describe('defaultUsernameBase', () => {
  it.each([
    ['Maya R.', 'maya'],
    ['  Maya   Rivera ', 'maya'],
    ['JOSÉ Álvarez', 'jose'],
    ["O'Brien Kelly", 'obrien'],
    ['Zoë', 'zoe'],
    ['R2D2 Droid', 'r2d2'],
  ])('slugs the first usable word of %j to %j', (name, base) => {
    expect(defaultUsernameBase(name)).toBe(base)
  })

  it('skips a leading word with nothing usable in it', () => {
    expect(defaultUsernameBase('张 Wei')).toBe('wei')
    expect(defaultUsernameBase('-- Sam')).toBe('sam')
  })

  it.each([null, '', '   ', '张伟', '!!!'])('falls back to "user" for %j', (name) => {
    expect(defaultUsernameBase(name)).toBe('user')
  })

  it('truncates a long first name so the suffix still fits', () => {
    const base = defaultUsernameBase('Bartholomewalexanderson Smith')
    expect(base).toBe('bartholomewalex')
    expect(defaultUsernameCandidate(base, DEFAULT_USERNAME_SUFFIX_MAX)).toHaveLength(USERNAME_MAX)
  })
})

describe('defaultUsernameCandidate', () => {
  it('joins the base and the number with an underscore', () => {
    expect(defaultUsernameCandidate('maya', 4821)).toBe('maya_4821')
  })

  it('draws from a 4-digit range', () => {
    expect(DEFAULT_USERNAME_SUFFIX_MIN).toBe(1000)
    expect(DEFAULT_USERNAME_SUFFIX_MAX).toBe(9999)
  })

  it.each([
    null,
    'Maya R.',
    'Admin',
    'User',
    'Root Access',
    'Bartholomewalexanderson',
    'A',
    '张伟',
    'Ünïcödé Nâme',
  ])('is a valid, unreserved username for %j at both ends of the range', (name) => {
    for (const suffix of [DEFAULT_USERNAME_SUFFIX_MIN, DEFAULT_USERNAME_SUFFIX_MAX]) {
      const candidate = defaultUsernameCandidate(defaultUsernameBase(name), suffix)
      expect(usernameSchema.safeParse(candidate).success).toBe(true)
      expect(isReservedUsername(candidate)).toBe(false)
    }
  })
})
