import { describe, expect, it } from 'vitest'

import { publicPageMetadata, publicPageUrl, SITE_NAME } from '@/lib/public-page-metadata'

const ORIGIN = 'https://cybond.crawfordyoung.dev'

describe('publicPageUrl', () => {
  it('gives the bare origin for the home page, the form Next renders for /', () => {
    expect(publicPageUrl('/')).toBe(ORIGIN)
  })

  it('appends any other path to the canonical origin', () => {
    expect(publicPageUrl('/login')).toBe(`${ORIGIN}/login`)
    expect(publicPageUrl('/privacy')).toBe(`${ORIGIN}/privacy`)
  })
})

describe('publicPageMetadata', () => {
  const metadata = publicPageMetadata({
    path: '/terms',
    title: 'Terms of Service | Cybond',
    description: 'The terms you agree to.',
  })

  it('carries the title and description', () => {
    expect(metadata.title).toBe('Terms of Service | Cybond')
    expect(metadata.description).toBe('The terms you agree to.')
  })

  it('points the canonical link at the page on the canonical origin', () => {
    expect(metadata.alternates).toEqual({ canonical: `${ORIGIN}/terms` })
  })

  it('carries a complete Open Graph block, since a page block replaces the layout one', () => {
    expect(metadata.openGraph).toEqual({
      url: `${ORIGIN}/terms`,
      title: 'Terms of Service | Cybond',
      description: 'The terms you agree to.',
      siteName: 'Cybond',
      type: 'website',
    })
  })

  it('names the site Cybond', () => {
    expect(SITE_NAME).toBe('Cybond')
  })

  // Metadata merges shallowly: a page that set `other` would drop the root
  // layout's, which carries the site-verification tag.
  it('never sets `other`, so the layout verification tag survives the merge', () => {
    expect(metadata).not.toHaveProperty('other')
  })
})
