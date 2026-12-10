import { handleCronRequest } from '@/server/cron/handler'
import { cleanupConversations } from '@/server/cron/cleanup-conversations'

// Vercel Cron, weekly (vercel.json). Vercel's docs advise force-dynamic so every
// invocation runs the function rather than a cached answer.
export const dynamic = 'force-dynamic'

export function GET(request: Request): Promise<Response> {
  return handleCronRequest(request, cleanupConversations)
}
