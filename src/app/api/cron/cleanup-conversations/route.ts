import { handleCronRequest } from '@/server/cron/handler'
import { cleanupConversations } from '@/server/cron/cleanup-conversations'

// Called weekly by .github/workflows/cron.yml. force-dynamic, so every
// invocation runs the job rather than getting a cached answer.
export const dynamic = 'force-dynamic'

export function GET(request: Request): Promise<Response> {
  return handleCronRequest(request, cleanupConversations)
}
