/** Neon's hosts: `ep-<name>.<region>.aws.neon.tech`, or `ep-<name>-pooler.…` through its pooler. */
const NEON_ENDPOINT = /^(ep-[a-z0-9-]+?)(-pooler)?(\..+\.neon\.tech)$/

/**
 * The connection string for a node-postgres Pool. A Neon address is pointed at
 * Neon's pooler, since every app instance keeps connections of its own, and
 * checks the server's certificate in full: `sslmode=require`, which Neon hands
 * out, is what node-postgres warns it will one day stop checking. Any other
 * address is returned as it is.
 */
export function pooledUrl(connectionString: string): string {
  const url = new URL(connectionString)
  const endpoint = NEON_ENDPOINT.exec(url.hostname)
  if (!endpoint) return connectionString
  url.hostname = `${endpoint[1]}-pooler${endpoint[3]}`
  url.searchParams.set('sslmode', 'verify-full')
  return url.toString()
}
