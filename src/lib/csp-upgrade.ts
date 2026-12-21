const PLAIN_HTTP_PROTOCOL = 'http:'

/**
 * Whether the CSP carries `upgrade-insecure-requests`. It is dropped only when
 * the configured app URL is plain http (localhost dev and e2e), where the
 * browser would otherwise upgrade fetch redirects to https and fail. Fails
 * safe: a missing, empty, unparsable or non-http value keeps the directive.
 */
export function shouldUpgradeInsecureRequests(appUrl: string | undefined): boolean {
  if (!appUrl) return true
  try {
    return new URL(appUrl).protocol !== PLAIN_HTTP_PROTOCOL
  } catch {
    return true
  }
}
