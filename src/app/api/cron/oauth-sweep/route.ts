import { handleCronRequest } from '@/server/cron/handler'
import { runOAuthSweep } from '@/server/cron/oauth-sweep'

// Called daily by .github/workflows/cron.yml. force-dynamic, so every
// invocation runs the job rather than getting a cached answer.
export const dynamic = 'force-dynamic'

export function GET(request: Request): Promise<Response> {
  return handleCronRequest(request, runOAuthSweep)
}
