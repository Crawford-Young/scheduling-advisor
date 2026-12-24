import { handleCronRequest } from '@/server/cron/handler'
import { sendReminders } from '@/server/cron/send-reminders'

export const dynamic = 'force-dynamic'
/** The send budget (`SEND_BUDGET_MS`, 50 s), the last send's 10 s, then 20 s for the note and two tries at giving claims back. */
export const maxDuration = 80

export function GET(request: Request): Promise<Response> {
  return handleCronRequest(request, sendReminders)
}
