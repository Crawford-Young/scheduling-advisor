import { handleCronRequest } from '@/server/cron/handler'
import { runOAuthSweep } from '@/server/cron/oauth-sweep'

// Vercel Cron, daily (vercel.json). Vercel's docs advise force-dynamic so every
// invocation runs the function rather than a cached answer.
export const dynamic = 'force-dynamic'

export function GET(request: Request): Promise<Response> {
  return handleCronRequest(request, runOAuthSweep)
}
