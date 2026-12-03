import { describe, expect, it } from 'vitest'
import nextConfig from '../../next.config'

describe('next.config redirects', () => {
  it('permanently redirects /activities to /habits (query, incl. ?edit=, passes through)', async () => {
    const redirects = await nextConfig.redirects!()
    expect(redirects).toContainEqual({
      source: '/activities',
      destination: '/habits',
      permanent: true,
    })
  })
})
