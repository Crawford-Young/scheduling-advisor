import 'server-only'
import { env } from '@/env'

// A plain module (never 'use server'): which deployment sold a subscription.
// Deployments can share a Stripe account while each has its own database, so
// checkout writes its address on what it sells, and "nobody here has this user
// id" means something only for a subscription that carries the same address.

/** The origin of a web address, null for anything else. */
function originOf(address: string | null | undefined): string | null {
  if (!address || !URL.canParse(address)) return null
  const { protocol, origin } = new URL(address)
  return protocol === 'https:' || protocol === 'http:' ? origin : null
}

/** What this deployment writes as `site` in Stripe metadata; null when it has no address. */
export function siteMarker(): string | null {
  return originOf(env.NEXT_PUBLIC_APP_URL)
}

/** Whether `marker` is this deployment's. No marker or no address is no match. */
export function isThisSite(marker: string | null | undefined): boolean {
  const site = siteMarker()
  return site !== null && originOf(marker) === site
}
