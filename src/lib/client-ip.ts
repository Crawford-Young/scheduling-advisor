const UNKNOWN_CLIENT = 'unknown'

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
 * address at all every such caller shares the `unknown` bucket.
 */
export function clientIp(req: Request): string {
  if (process.env.VERCEL === '1') {
    const vercel = req.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
    if (vercel) return vercel
  }
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
  return forwarded || UNKNOWN_CLIENT
}
