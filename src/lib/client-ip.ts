const UNKNOWN_CLIENT = 'unknown'
const IPV6_GROUPS = 8
const IPV6_PREFIX_GROUPS = 4
const IPV4_OCTETS = 4
const IPV4_MAX_OCTET = 255
const MAPPED_ZERO_GROUPS = 5
const MAPPED_MARKER_GROUP = 0xffff
const HEX_BASE = 16
const BYTE_BITS = 8
const MIN_FILL_GROUPS = 1
const IPV4_PART = /^\d{1,3}$/
const IPV6_GROUP = /^[0-9a-f]{1,4}$/

/** Dotted IPv4 to its two 16-bit groups, or null when it is not a valid IPv4. */
function ipv4ToGroups(text: string): readonly number[] | null {
  const parts = text.split('.')
  if (parts.length !== IPV4_OCTETS) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!IPV4_PART.test(part)) return null
    const octet = Number(part)
    if (octet > IPV4_MAX_OCTET) return null
    octets.push(octet)
  }
  const [a = 0, b = 0, c = 0, d = 0] = octets
  return [(a << BYTE_BITS) | b, (c << BYTE_BITS) | d]
}

/** The eight 16-bit groups of an IPv6 text, or null when it does not parse. */
function ipv6ToGroups(text: string): readonly number[] | null {
  const halves = text.split('::')
  if (halves.length > 2) return null
  // A dotted IPv4 tail is valid only as the last token of the text's last half.
  const parse = (half: string | undefined, isLastHalf: boolean): number[] | null => {
    if (!half) return []
    const tokens = half.split(':')
    const groups: number[] = []
    for (const [i, token] of tokens.entries()) {
      if (token.includes('.')) {
        if (!isLastHalf || i !== tokens.length - 1) return null
        const tail = ipv4ToGroups(token)
        if (!tail) return null
        groups.push(...tail)
      } else if (IPV6_GROUP.test(token)) {
        groups.push(Number.parseInt(token, HEX_BASE))
      } else {
        return null
      }
    }
    return groups
  }
  const head = parse(halves[0], halves.length === 1)
  const tail = halves.length === 2 ? parse(halves[1], true) : []
  if (!head || !tail) return null
  if (halves.length === 1) return head.length === IPV6_GROUPS ? head : null
  const fill = IPV6_GROUPS - head.length - tail.length
  if (fill < MIN_FILL_GROUPS) return null
  return [...head, ...Array<number>(fill).fill(0), ...tail]
}

/**
 * The per-IP bucket for an address. IPv6 collapses to its /64 prefix, because
 * one host usually owns a whole /64 and could otherwise rotate addresses past
 * every limit; an IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) is that IPv4.
 * IPv4 and anything unparseable come back unchanged. Pure string work, so it
 * runs on any runtime.
 */
export function ipBucket(raw: string): string {
  if (!raw.includes(':')) return raw
  const text = raw.replace(/^\[|\]$|%.*$/g, '').toLowerCase()
  const groups = ipv6ToGroups(text)
  if (!groups) return raw
  const mapped =
    groups.slice(0, MAPPED_ZERO_GROUPS).every((g) => g === 0) &&
    groups[MAPPED_ZERO_GROUPS] === MAPPED_MARKER_GROUP
  if (mapped) {
    const [hi = 0, lo = 0] = groups.slice(IPV6_GROUPS - 2)
    return [hi >> BYTE_BITS, hi & IPV4_MAX_OCTET, lo >> BYTE_BITS, lo & IPV4_MAX_OCTET].join('.')
  }
  return `${groups
    .slice(0, IPV6_PREFIX_GROUPS)
    .map((g) => g.toString(HEX_BASE))
    .join(':')}::/64`
}

/**
 * The caller's address, for a per-IP rate-limit key. Never the LEFTMOST
 * `x-forwarded-for` entry: behind Google's front end the client's own value is
 * kept and the real address is appended, so the leftmost entry is
 * attacker-chosen. `x-vercel-forwarded-for` is trusted ONLY on Vercel
 * (`VERCEL=1`), whose edge sets it; anywhere else it is an ordinary
 * client-sent header. Off Vercel the RIGHTMOST entry is the one the platform
 * appended. If a load balancer appends its own address after the client's,
 * that entry is shared by every visitor, so the per-IP bucket becomes one
 * site-wide bucket: confirm the App Hosting header layout at cutover. With no
 * address at all every such caller shares the `unknown` bucket. IPv6 callers
 * are keyed by their /64 (see `ipBucket`).
 */
export function clientIp(req: Pick<Request, 'headers'>): string {
  if (process.env.VERCEL === '1') {
    const vercel = req.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
    if (vercel) return ipBucket(vercel)
  }
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
  return forwarded ? ipBucket(forwarded) : UNKNOWN_CLIENT
}
