import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  ADSENSE_ACCOUNT_META,
  ADSENSE_CLIENT,
  ADSENSE_PUBLISHER_ID,
  ADSENSE_SCRIPT_SRC,
  ADSENSE_SLOT_CYBOND,
  adsDisabled,
  planSeesAds,
  resolveAdSlot,
} from '@/lib/adsense'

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

describe('ad unit ids', () => {
  it('names the ad client as ca- plus the publisher id', () => {
    expect(ADSENSE_CLIENT).toBe('ca-pub-4628379278051632')
  })

  it('loads the AdSense loader for that client', () => {
    expect(ADSENSE_SCRIPT_SRC).toBe(
      'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-4628379278051632',
    )
  })

  it('defaults to the Cybond ad unit slot', () => {
    expect(ADSENSE_SLOT_CYBOND).toBe('2520849293')
  })
})

describe('resolveAdSlot', () => {
  it('uses the Cybond slot when no override is set', () => {
    expect(resolveAdSlot(undefined)).toBe('2520849293')
  })

  it('uses the Cybond slot when the override is empty', () => {
    expect(resolveAdSlot('')).toBe('2520849293')
  })

  it('uses the override when one is set', () => {
    expect(resolveAdSlot('1234567890')).toBe('1234567890')
  })
})

describe('adsDisabled', () => {
  it('is on only when the kill switch is 1', () => {
    expect(adsDisabled('1')).toBe(true)
    expect(adsDisabled('0')).toBe(false)
    expect(adsDisabled('')).toBe(false)
    expect(adsDisabled(undefined)).toBe(false)
  })
})

describe('planSeesAds', () => {
  it('shows ads to a member with no plan', () => {
    expect(planSeesAds(null)).toBe(true)
    expect(planSeesAds(undefined)).toBe(true)
  })

  it.each(['starter', 'growth', 'pro', 'comped'] as const)('shows no ads on %s', (plan) => {
    expect(planSeesAds(plan)).toBe(false)
  })
})
