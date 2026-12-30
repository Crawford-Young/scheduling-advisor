// The browser's site access, asked for site by site. The options page asks with
// the same words the service worker checks by.

const ACCESS_PATTERN = /^\*:\/\/\*\.([^/*]+)\/\*$/

/** The access one site's redirect needs: the site and its subdomains. */
export function siteAccess(domain: string): string {
  return `*://*.${domain}/*`
}

/** The site accesses in `origins`, asked for here, whose site is on the list no more. */
export function staleAccess(origins: readonly string[], domains: readonly string[]): string[] {
  return origins.filter((origin) => {
    const domain = ACCESS_PATTERN.exec(origin)?.[1]
    return domain !== undefined && !domains.includes(domain)
  })
}
