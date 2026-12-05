/**
 * AdSense ids and the rules for who sees the ad unit (#129). Pure: no env and
 * no server imports, so the client `AdUnit` can import it. The publisher id is
 * the one published in `public/ads.txt` (a unit test keeps the two equal).
 */
export const ADSENSE_PUBLISHER_ID = 'pub-4628379278051632'

/** The ad client id, as AdSense writes it in `data-ad-client` and the loader URL. */
export const ADSENSE_CLIENT = `ca-${ADSENSE_PUBLISHER_ID}`

/** The root layout's `metadata.other`: `<meta name="google-adsense-account">`. */
export const ADSENSE_ACCOUNT_META: Readonly<Record<string, string>> = {
  'google-adsense-account': ADSENSE_CLIENT,
}

/** The AdSense loader. Rendered only inside the free-member ad unit. */
export const ADSENSE_SCRIPT_SRC = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`

/** The Cybond display unit (a public id). `NEXT_PUBLIC_ADSENSE_SLOT_CYBOND` overrides it. */
export const ADSENSE_SLOT_CYBOND = '2520849293'

/** The slot to render: the override when one is set, else the Cybond unit. */
export function resolveAdSlot(override: string | undefined): string {
  return override || ADSENSE_SLOT_CYBOND
}

/** The kill switch: `NEXT_PUBLIC_ADSENSE_DISABLED=1` renders no unit and loads no script. */
export function adsDisabled(flag: string | undefined): boolean {
  return flag === '1'
}

/**
 * Ads are for members with no plan. Any plan, paid or `comped`, sees none.
 * Takes the plan of the session user only; the caller reads it from `auth()`.
 */
export function planSeesAds(plan: string | null | undefined): boolean {
  return !plan
}
