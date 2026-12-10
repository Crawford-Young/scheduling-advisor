import { BlockList, isIP } from 'node:net'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import { DEFAULT_CIMD_DEPS } from './cimd-transport'
import { checkedClientMetadata } from './client-metadata'
import { MAX_CLIENT_ID_LENGTH } from './config'
import type { CimdClientInput } from './store'

// Client ID Metadata Documents (design §2.2, §10, docs/agents/mcp-oauth.md):
// a client whose `client_id` is an https URL is described by the JSON at
// that URL. A plain server-only module. Fetching a URL a stranger chose is
// an SSRF risk, so: https on 443 only, no IP literal, every resolved
// address checked against the block list, the connection pinned to a vetted
// address, no redirects, one 3 s deadline over DNS and the request, 16 KiB,
// JSON only, and the document must name itself exactly. A refusal is never
// cached; the caller limits fetches per IP and client id (limits.ts, fail closed).

export const CIMD_TIMEOUT_MS = 3000
export const CIMD_MAX_BYTES = 16 * 1024
export const CIMD_MIN_CACHE_SECONDS = 5 * 60
export const CIMD_MAX_CACHE_SECONDS = 24 * 60 * 60
const HTTP_OK = 200
const JSON_MEDIA_TYPE = 'application/json'
const MAX_AGE = /(?:^|[\s,])max-age=(\d+)/i
const NOT_STORABLE = /(?:^|[\s,])no-(?:store|cache)(?:$|[\s,=])/i
const IPV6_FAMILY = 6

export interface CimdRequest {
  readonly url: URL
  /** The vetted address to connect to: the transport never resolves the host itself. */
  readonly address: string
  readonly maxBytes: number
  readonly signal: AbortSignal
}

export interface CimdResponse {
  readonly status: number
  readonly contentType: string | null
  readonly cacheControl: string | null
  /** Null when the body grew past `maxBytes`. */
  readonly body: string | null
}

/** The outbound seams, injected so tests never touch DNS or the network. */
export interface CimdDeps {
  readonly resolve: (hostname: string) => Promise<readonly string[]>
  readonly transport: (request: CimdRequest) => Promise<CimdResponse>
}

/**
 * Never fetched from: loopback, private, shared (CGNAT), link-local (cloud
 * metadata), documentation, benchmarking, multicast and reserved ranges, and
 * on IPv6 also every range that embeds an IPv4 address (mapped, compatible,
 * NAT64, 6to4, Teredo), unique-local and site-local. Two lists: Node's
 * BlockList matches an IPv4 address against IPv6 rules through its mapped
 * form, so `::ffff:0:0/96` in one shared list would block every IPv4 host.
 */
const BLOCKED_V4 = new BlockList()
const BLOCKED_V6 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_V4.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 96],
  ['::ffff:0:0', 96],
  // SIIT IPv4-translated addresses (RFC 2765 §2.1).
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED_V6.addSubnet(network, prefix, 'ipv6')
}

const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().optional(),
  client_uri: z.string().optional(),
  redirect_uris: z.array(z.string()),
  token_endpoint_auth_method: z.literal('none').optional(),
  client_secret: z.undefined().optional(),
  client_secret_expires_at: z.undefined().optional(),
})

/** True for anything but a public unicast address (a non-address included). */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return true
  return family === IPV6_FAMILY
    ? BLOCKED_V6.check(address, 'ipv6')
    : BLOCKED_V4.check(address, 'ipv4')
}

/**
 * A client id that names a metadata document: an https URL on the default
 * port, already in canonical form (so it compares exactly), with a path, no
 * userinfo, no fragment and a host name rather than an IP literal.
 */
export function isCimdClientId(id: string): boolean {
  if (id.length > MAX_CLIENT_ID_LENGTH || id.includes('#')) return false
  let url: URL
  try {
    url = new URL(id)
  } catch {
    return false
  }
  return (
    url.href === id &&
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.pathname !== '/' &&
    !url.hostname.startsWith('[') &&
    isIP(url.hostname) === 0
  )
}

/** How long fetched metadata may be reused: its max-age, held to 5 min to 24 h. */
export function cacheSecondsOf(cacheControl: string | null): number {
  if (cacheControl === null || NOT_STORABLE.test(cacheControl)) return CIMD_MIN_CACHE_SECONDS
  const maxAge = Number(MAX_AGE.exec(cacheControl)?.[1] ?? 0)
  return Math.min(CIMD_MAX_CACHE_SECONDS, Math.max(CIMD_MIN_CACHE_SECONDS, maxAge))
}

class CimdRefusal extends Error {}

function refuse(reason: string): never {
  throw new CimdRefusal(reason)
}

async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new CimdRefusal('timed out'))
    }, CIMD_TIMEOUT_MS)
  })
  try {
    return await Promise.race([work(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return refuse('body is not JSON')
  }
}

function documentOf(response: CimdResponse): unknown {
  if (response.status !== HTTP_OK) refuse(`status ${response.status}`)
  const type = response.contentType?.split(';')[0]?.trim().toLowerCase()
  if (type !== JSON_MEDIA_TYPE) refuse('not application/json')
  if (response.body === null) refuse('body over the size cap')
  return parseJson(response.body)
}

async function fetchDocument(clientId: string, deps: CimdDeps): Promise<CimdClientInput> {
  const url = new URL(clientId)
  const response = await withDeadline(async (signal) => {
    const addresses = await deps.resolve(url.hostname)
    const [address] = addresses
    if (address === undefined || addresses.some(isBlockedAddress)) {
      refuse('host resolves to a blocked address')
    }
    return deps.transport({ url, address, maxBytes: CIMD_MAX_BYTES, signal })
  })
  const parsed = documentSchema.safeParse(documentOf(response))
  if (!parsed.success) refuse('document does not match the schema')
  if (parsed.data.client_id !== clientId) refuse('client_id does not name this URL')
  const checked = checkedClientMetadata(parsed.data)
  if (!checked.ok) refuse(checked.error)
  return { id: clientId, ...checked.metadata, cacheSeconds: cacheSecondsOf(response.cacheControl) }
}

/**
 * The metadata document at `clientId`, checked, as the client to upsert; or
 * null when the id is not a document URL or anything about the fetch or the
 * document is refused. Never throws.
 */
export async function fetchClientMetadata(
  clientId: string,
  deps: CimdDeps = DEFAULT_CIMD_DEPS,
): Promise<CimdClientInput | null> {
  if (!isCimdClientId(clientId)) return null
  try {
    return await fetchDocument(clientId, deps)
  } catch (error) {
    const reason = error instanceof CimdRefusal ? error.message : 'fetch failed'
    logger.warn({ clientId, reason }, 'CIMD fetch refused')
    return null
  }
}
