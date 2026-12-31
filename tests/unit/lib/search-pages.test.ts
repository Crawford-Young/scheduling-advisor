import { describe, it, expect } from 'vitest'
import { PAGE_INDEX, filterPages } from '@/lib/search-pages'

describe('PAGE_INDEX', () => {
  it('indexes the five nav destinations first, in nav order, then Templates, Goals, the check-in, Tokens and Settings', () => {
    expect(PAGE_INDEX.map((p) => [p.label, p.route])).toEqual([
      ['Calendar', '/calendar'],
      ['Events', '/events'],
      ['Chat', '/reflections'],
      ['Friends', '/friends'],
      ['Me', '/me'],
      ['Templates', '/templates'],
      ['Goals', '/goals'],
      ['Daily check-in', '/check-in'],
      ['Tokens', '/tokens'],
      ['Settings', '/settings'],
    ])
  })

  it('does not index "/", which redirects signed-in users back to /calendar', () => {
    expect(PAGE_INDEX.map((p) => p.route)).not.toContain('/')
  })

  it('no longer indexes /feed, which redirects to /friends', () => {
    expect(PAGE_INDEX.map((p) => p.route)).not.toContain('/feed')
  })

  it('finds Friends by the old People words', () => {
    for (const query of ['people', 'users', 'find']) {
      expect(filterPages(query, PAGE_INDEX).map((p) => p.route)).toContain('/friends')
    }
  })

  it('finds Cy by reflections and chat', () => {
    for (const query of ['reflections', 'chat', 'history']) {
      expect(filterPages(query, PAGE_INDEX).map((p) => p.route)).toContain('/reflections')
    }
  })

  // #804: the check-in is its own page, found by its name and the day's words.
  it('finds the daily check-in by its name and the day', () => {
    for (const query of ['check-in', 'check in', 'today', 'rating']) {
      expect(filterPages(query, PAGE_INDEX).map((p) => p.route)).toContain('/check-in')
    }
  })

  // #828: Templates is its own page, found by its name and what it holds.
  it('finds Templates by its name and the words for what it holds', () => {
    for (const query of ['template', 'presets', 'reuse']) {
      expect(filterPages(query, PAGE_INDEX).map((p) => p.route)).toContain('/templates')
    }
  })

  it('finds Settings by preferences and integrations', () => {
    for (const query of ['settings', 'preferences', 'integrations']) {
      expect(filterPages(query, PAGE_INDEX).map((p) => p.route)).toContain('/settings')
    }
  })

  it('finds Me by account and profile', () => {
    for (const query of ['account', 'profile', 'sign out']) {
      expect(filterPages(query, PAGE_INDEX).map((p) => p.route)).toContain('/me')
    }
  })

  it('finds Friends by its label', () => {
    expect(filterPages('friend', PAGE_INDEX).map((p) => p.route)).toContain('/friends')
  })
})

describe('filterPages', () => {
  it('returns all entries for an empty query', () => {
    expect(filterPages('', PAGE_INDEX)).toEqual(PAGE_INDEX)
  })

  it('matches case-insensitively on label from the first character', () => {
    expect(filterPages('c', PAGE_INDEX).map((p) => p.label)).toContain('Calendar')
  })

  it('finds Events by its label and by the old "habits" and "activities" names', () => {
    expect(filterPages('events', PAGE_INDEX).map((p) => p.route)).toContain('/events')
    expect(filterPages('habit', PAGE_INDEX).map((p) => p.route)).toEqual(['/events'])
    expect(filterPages('activities', PAGE_INDEX).map((p) => p.route)).toEqual(['/events'])
  })

  it('matches on keywords', () => {
    expect(filterPages('conversations', PAGE_INDEX).map((p) => p.label)).toContain('Chat')
  })

  it("finds Chat by its label and by the assistant's name", () => {
    expect(filterPages('chat', PAGE_INDEX).map((p) => p.route)).toEqual(['/reflections'])
    expect(filterPages('cy', PAGE_INDEX).map((p) => p.route)).toEqual(['/reflections'])
  })

  it('returns empty when nothing matches', () => {
    expect(filterPages('zzzz', PAGE_INDEX)).toEqual([])
  })

  it('filters caller-appended dynamic entries too', () => {
    const entries = [...PAGE_INDEX, { label: 'My profile', route: '/u/crawford', keywords: ['me'] }]
    expect(filterPages('profile', entries).map((p) => p.route)).toContain('/u/crawford')
  })
})
