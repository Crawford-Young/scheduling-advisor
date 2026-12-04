import { describe, it, expect } from 'vitest'
import { PAGE_INDEX, filterPages } from '@/lib/search-pages'

describe('PAGE_INDEX', () => {
  it('indexes every primary sidebar destination, including /friends', () => {
    const routes = PAGE_INDEX.map((p) => p.route)
    for (const route of [
      '/calendar',
      '/habits',
      '/feed',
      '/reflections',
      '/friends',
      '/tokens',
      '/settings',
    ]) {
      expect(routes).toContain(route)
    }
  })

  it('does not index "/", which redirects signed-in users back to /calendar', () => {
    expect(PAGE_INDEX.map((p) => p.route)).not.toContain('/')
  })

  it('labels /feed "People" to match the sidebar and the page heading', () => {
    expect(PAGE_INDEX.find((p) => p.route === '/feed')?.label).toBe('People')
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

  it('finds Habits by its label and by the old "activities" name', () => {
    expect(filterPages('habit', PAGE_INDEX).map((p) => p.route)).toEqual(['/habits'])
    expect(filterPages('activities', PAGE_INDEX).map((p) => p.route)).toEqual(['/habits'])
  })

  it('matches on keywords', () => {
    expect(filterPages('conversations', PAGE_INDEX).map((p) => p.label)).toContain('Reflections')
  })

  it('returns empty when nothing matches', () => {
    expect(filterPages('zzzz', PAGE_INDEX)).toEqual([])
  })

  it('filters caller-appended dynamic entries too', () => {
    const entries = [...PAGE_INDEX, { label: 'My profile', route: '/u/crawford', keywords: ['me'] }]
    expect(filterPages('profile', entries).map((p) => p.route)).toContain('/u/crawford')
  })
})
