import type { Metadata } from 'next'

import { SITE_URL } from '@/lib/site-routes'

export const SITE_NAME = 'Cybond'

const ROOT_PATH = '/'

export interface PublicPageMetadataInput {
  readonly path: string
  readonly title: string
  readonly description: string
}

/**
 * The absolute URL of a public page on the canonical origin, in the form Next
 * renders it: the home page is the bare origin, with no trailing slash.
 */
export function publicPageUrl(path: string): string {
  return path === ROOT_PATH ? SITE_URL : `${SITE_URL}${path}`
}

/**
 * The single source of a public page's canonical link and Open Graph block,
 * built from `SITE_URL`, never from an env var. Metadata merges shallowly, so a
 * page's `openGraph` replaces the layout's whole: every public page carries a
 * complete block. It never sets `other`, which would drop the layout's
 * site-verification tag.
 */
export function publicPageMetadata({
  path,
  title,
  description,
}: PublicPageMetadataInput): Metadata {
  const url = publicPageUrl(path)
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { url, title, description, siteName: SITE_NAME, type: 'website' },
  }
}
