import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { ADSENSE_ACCOUNT_META, ADSENSE_PUBLISHER_ID } from '@/lib/adsense'

describe('ADSENSE_ACCOUNT_META', () => {
  it('is the site-verification meta tag, valued ca- plus the publisher id', () => {
    expect(ADSENSE_ACCOUNT_META).toEqual({ 'google-adsense-account': 'ca-pub-4628379278051632' })
  })
})

describe('ADSENSE_PUBLISHER_ID', () => {
  it('matches the publisher id published in public/ads.txt', () => {
    const adsTxt = readFileSync(path.resolve(__dirname, '../../../public/ads.txt'), 'utf8')
    expect(adsTxt).toContain(`google.com, ${ADSENSE_PUBLISHER_ID}, DIRECT`)
  })
})
