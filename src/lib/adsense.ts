/**
 * The publisher id, as published in `public/ads.txt` (a unit test keeps the
 * two equal). Only the site-verification meta tag uses it: there is no ad code.
 */
export const ADSENSE_PUBLISHER_ID = 'pub-4628379278051632'

/** The root layout's `metadata.other`: `<meta name="google-adsense-account">`. */
export const ADSENSE_ACCOUNT_META: Readonly<Record<string, string>> = {
  'google-adsense-account': `ca-${ADSENSE_PUBLISHER_ID}`,
}
