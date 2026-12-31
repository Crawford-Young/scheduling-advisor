import { describe, expect, it } from 'vitest'
import { SITE_URL } from '@/lib/site-routes'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import {
  blockedSitesSchema,
  readableBlockedSitesSchema,
  MAX_RULE_TITLES,
  RULE_TITLES_CAP_ERROR,
  RULE_TITLE_EMPTY_ERROR,
  RULE_TITLE_TOO_LONG_ERROR,
  SITE_EMPTY_ERROR,
  SITE_INVALID_ERROR,
  SITE_OWN_ERROR,
  addRuleTitle,
  addSiteRuleSchema,
  removeSiteRuleSchema,
  siteDomainSchema,
  storedSiteRule,
  titleKey,
  changedSiteRule,
  mergeRuleTitles,
  siteRuleChangesSchema,
} from './site-blocking'

// Site blocking's shared rules (#841, docs/agents/site-blocking.md).

const ID = '3b0f1f0e-1d56-4c6e-9d4c-2f8f8f6f0a11'

function messageOf(raw: string): string | null {
  const parsed = siteDomainSchema.safeParse(raw)
  return parsed.success ? null : parsed.error.issues[0]!.message
}

describe('siteDomainSchema', () => {
  it.each([
    ['example.com', 'example.com'],
    ['  Example.COM  ', 'example.com'],
    ['https://example.com/watch?v=1#t', 'example.com'],
    ['http://example.com:8080/a', 'example.com'],
    ['example.com:443/path', 'example.com'],
    ['www.example.com', 'example.com'],
    ['https://www.example.co.uk/', 'example.co.uk'],
    ['news.example.com', 'news.example.com'],
    ['example.com.', 'example.com'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['XN--BCHER-KVA.example', 'xn--bcher-kva.example'],
    ['www.com', 'www.com'],
    ['www.www.example.com', 'example.com'],
    // Only an ending would be left, so the name keeps its `www.`.
    ['www.co.uk', 'www.co.uk'],
    ['www.www.co.uk', 'www.co.uk'],
    ['3.example', '3.example'],
    // No suffix list here: a public suffix is taken as typed and blocks what is under it.
    ['co.uk', 'co.uk'],
  ])('reads %s as %s', (raw, domain) => {
    expect(siteDomainSchema.parse(raw)).toBe(domain)
  })

  it.each([
    'www.www.example.com',
    'www.www.www.com',
    'www.co.uk',
    'www.www.co.uk',
    'WWW.www.a.co.uk.',
  ])('reads what it made of %s as the same site again', (raw) => {
    const domain = siteDomainSchema.parse(raw)
    expect(siteDomainSchema.parse(domain)).toBe(domain)
  })

  it.each(['', '   '])('asks for a site when given nothing (%j)', (raw) => {
    expect(messageOf(raw)).toBe(SITE_EMPTY_ERROR)
  })

  it.each([
    ['one label', 'localhost'],
    ['a bare top-level domain', 'com'],
    ['a dotted top-level domain', '.com'],
    ['an IPv4 address', '192.0.2.1'],
    ['an IPv4 address written as a number', '3221225985'],
    ['an IPv4 address in hex', '0xc0.0x00.0x02.0x01'],
    ['an IPv6 address', 'http://[2001:db8::1]/'],
    ['a number for its last label', 'example.123'],
    ['spaces', 'my site.com'],
    ['a wildcard', '*.example.com'],
    ['an underscore', 'a_b.example.com'],
    ['a leading hyphen', '-a.example.com'],
    ['an empty label', 'a..example.com'],
    ['another scheme', 'ftp://example.com'],
    ['a script URL', 'javascript:alert(1)'],
    ['a sign-in part', 'https://someone@example.com'],
    ['a password part', 'https://:secret@example.com'],
    ['a label over 63 characters', `${'a'.repeat(64)}.example`],
    ['a last label over 63 characters', `example.${'a'.repeat(64)}`],
    ['a last label that starts with a hyphen', 'example.-com'],
    ['a name over 253 characters', `${'a.'.repeat(126)}example`],
    ['far too much text', `example.com/${'a'.repeat(3000)}`],
  ])('refuses %s', (_name, raw) => {
    expect(messageOf(raw)).toBe(SITE_INVALID_ERROR)
  })

  it('refuses Cybond itself, anything under it, and any domain holding it', () => {
    const own = new URL(SITE_URL).hostname
    const parent = own.slice(own.indexOf('.') + 1)
    for (const raw of [SITE_URL, own.toUpperCase(), `www.${own}`, `a.${own}`, parent]) {
      expect(messageOf(raw)).toBe(SITE_OWN_ERROR)
    }
    expect(messageOf(`not${own}`)).toBeNull()
  })
})

describe('titleKey', () => {
  it('compares whole titles, spaces around them and case aside', () => {
    expect(titleKey('  Gym ')).toBe(titleKey('gYM'))
    expect(titleKey('Gym')).not.toBe(titleKey('Gym class'))
    expect(titleKey('a  b')).not.toBe(titleKey('a b'))
  })

  it('reads a composed and a decomposed letter as one', () => {
    expect(titleKey('Caf\u00e9')).toBe(titleKey('Cafe\u0301'))
  })
})

describe('the action schemas', () => {
  it('cleans the site and the titles, keeping one of each title', () => {
    expect(
      addSiteRuleSchema.parse({ site: 'https://Example.com/a', titles: [' Gym ', 'gym', 'Yoga'] }),
    ).toEqual({ site: 'example.com', titles: ['Gym', 'Yoga'] })
  })

  it('allows no titles: the site is always blocked', () => {
    expect(addSiteRuleSchema.parse({ site: 'example.com', titles: [] }).titles).toEqual([])
  })

  it.each([
    ['an empty title', ['  '], RULE_TITLE_EMPTY_ERROR],
    ['a title over the event cap', ['a'.repeat(MAX_TITLE_LENGTH + 1)], RULE_TITLE_TOO_LONG_ERROR],
    [
      'too many titles',
      Array.from({ length: MAX_RULE_TITLES + 1 }, (_, i) => `Event ${i}`),
      RULE_TITLES_CAP_ERROR,
    ],
  ])('refuses %s', (_name, titles, message) => {
    const parsed = addSiteRuleSchema.safeParse({ site: 'example.com', titles })
    expect(parsed.error?.issues[0]?.message).toBe(message)
    expect(parsed.error?.issues[0]?.path[0]).toBe('titles')
  })

  it('refuses any extra key, such as a user id', () => {
    const rule = { site: 'example.com', titles: [] }
    expect(addSiteRuleSchema.safeParse({ ...rule, userId: 'u2' }).success).toBe(false)
    expect(siteRuleChangesSchema.safeParse({ id: ID, userId: 'u2' }).success).toBe(false)
    expect(removeSiteRuleSchema.safeParse({ id: ID, userId: 'u2' }).success).toBe(false)
  })

  it('takes a uuid for a rule', () => {
    expect(removeSiteRuleSchema.safeParse({ id: ID }).success).toBe(true)
    expect(removeSiteRuleSchema.safeParse({ id: 'x' }).success).toBe(false)
    expect(siteRuleChangesSchema.safeParse({ id: 'x' }).success).toBe(false)
  })
})

describe('an edit of a rule', () => {
  const OPENED = { id: ID, domain: 'example.com', titles: ['Gym', 'Lunch'] }

  it('names the site and the titles added and taken off, each only when changed', () => {
    const { titles } = OPENED
    expect(changedSiteRule({ site: 'https://www.Example.com/a', titles }, OPENED)).toEqual({})
    expect(changedSiteRule({ site: 'other.example', titles }, OPENED)).toEqual({
      site: 'other.example',
    })
    expect(changedSiteRule({ site: 'example.com', titles: ['Lunch', 'Walk'] }, OPENED)).toEqual({
      titles: { added: ['Walk'], removed: ['Gym'] },
    })
    // Spelled again: the same title to match, another one to show.
    expect(changedSiteRule({ site: 'example.com', titles: ['GYM', 'Lunch'] }, OPENED)).toEqual({
      titles: { added: ['GYM'], removed: ['Gym'] },
    })
  })

  it('is read cleaned, and leaves out what it does not name', () => {
    expect(siteRuleChangesSchema.parse({ id: ID })).toEqual({ id: ID })
    expect(
      siteRuleChangesSchema.parse({
        id: ID,
        site: 'https://Example.com/a',
        titles: { added: [' Walk ', 'walk'], removed: ['Gym'] },
      }),
    ).toEqual({ id: ID, site: 'example.com', titles: { added: ['Walk'], removed: ['Gym'] } })
  })

  it('is never a whole rule, which an older page sends', () => {
    const whole = { id: ID, site: 'example.com', titles: [] as string[] }
    expect(siteRuleChangesSchema.safeParse(whole).success).toBe(false)
    expect(siteRuleChangesSchema.safeParse({ ...whole, titles: ['Gym'] }).success).toBe(false)
  })

  it('adds to and takes from the titles stored now', () => {
    expect(mergeRuleTitles({ added: ['Walk'], removed: ['gym'] }, ['Gym', 'Study'])).toEqual([
      'Study',
      'Walk',
    ])
    expect(mergeRuleTitles({ added: ['study'], removed: ['Lunch'] }, ['Study'])).toEqual(['Study'])
    expect(mergeRuleTitles({ added: ['GYM'], removed: ['Gym'] }, ['Gym'])).toEqual(['GYM'])
  })

  it('holds the cap on the list it makes', () => {
    const full = Array.from({ length: MAX_RULE_TITLES }, (_, i) => `Event ${i}`)
    expect(mergeRuleTitles({ added: ['One more'], removed: [] }, full)).toBeNull()
    expect(mergeRuleTitles({ added: ['One more'], removed: ['Event 0'] }, full)).toHaveLength(
      MAX_RULE_TITLES,
    )
  })
})

describe('addRuleTitle', () => {
  it('adds a cleaned title at the end', () => {
    expect(addRuleTitle(['Gym'], ' Yoga ')).toEqual({ titles: ['Gym', 'Yoga'] })
  })

  it('keeps the list as it is for a title already on it', () => {
    expect(addRuleTitle(['Gym'], 'GYM')).toEqual({ titles: ['Gym'] })
  })

  it('says why a title cannot be added', () => {
    expect(addRuleTitle([], ' ')).toEqual({ error: RULE_TITLE_EMPTY_ERROR })
    const full = Array.from({ length: MAX_RULE_TITLES }, (_, i) => `Event ${i}`)
    expect(addRuleTitle(full, 'One more')).toEqual({ error: RULE_TITLES_CAP_ERROR })
  })
})

describe('storedSiteRule', () => {
  const RULE = { id: 'rule-1', domain: 'example.com', titles: ['Gym'] }

  it('takes a row the settings could have written', () => {
    expect(storedSiteRule(RULE)).toEqual(RULE)
    expect(storedSiteRule({ ...RULE, titles: [] })).toEqual({ ...RULE, titles: [] })
  })

  it.each([
    ['a URL for a domain', { ...RULE, domain: 'https://example.com/a' }],
    ['a domain with a space', { ...RULE, domain: 'my site.com' }],
    ['a domain in upper case', { ...RULE, domain: 'Example.com' }],
    ['one label', { ...RULE, domain: 'com' }],
    ['titles that are not a list', { ...RULE, titles: { a: 1 } }],
    ['a title that is not text', { ...RULE, titles: ['Gym', 7] }],
    ['an empty title', { ...RULE, titles: ['Gym', ' '] }],
    ['a title over the event cap', { ...RULE, titles: ['a'.repeat(MAX_TITLE_LENGTH + 1)] }],
    [
      'too many titles',
      { ...RULE, titles: Array.from({ length: MAX_RULE_TITLES + 1 }, (_, i) => `Event ${i}`) },
    ],
  ])('drops a row with %s', (_name, row) => {
    expect(storedSiteRule(row)).toBeNull()
  })
})

describe('the response schema', () => {
  const answer = {
    rules: [{ domain: 'example.com', titles: ['Gym'] }],
    windows: [{ start: '2026-12-29T10:00:00.000Z', end: '2026-12-29T11:00:00.000Z', title: 'Gym' }],
  }

  it('takes exactly the allowed keys', () => {
    expect(blockedSitesSchema.parse(answer)).toEqual(answer)
  })

  it.each([
    ['a user id beside the lists', { ...answer, userId: 'u1' }],
    ['an id on a rule', { ...answer, rules: [{ ...answer.rules[0], id: ID }] }],
    ['a location on a window', { ...answer, windows: [{ ...answer.windows[0], location: 'x' }] }],
    [
      'a time that is no instant',
      { ...answer, windows: [{ ...answer.windows[0], start: '10:00' }] },
    ],
  ])('refuses %s', (_name, value) => {
    expect(blockedSitesSchema.safeParse(value).success).toBe(false)
  })

  it('has a reading side that leaves out fields it does not know, at every level', () => {
    const more = { later: 1 }
    const wider = {
      rules: answer.rules.map((rule) => ({ ...rule, ...more })),
      windows: answer.windows.map((window) => ({ ...window, ...more })),
      ...more,
    }
    expect(readableBlockedSitesSchema.parse(wider)).toEqual(answer)
    expect(readableBlockedSitesSchema.safeParse({ rules: answer.rules }).success).toBe(false)
  })
})
