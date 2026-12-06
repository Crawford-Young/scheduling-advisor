import { handleFeedbackRequest } from '@/server/feedback'

// Admin-only feedback (company-ops#34); the logic lives in src/server/feedback.ts.
export async function POST(req: Request): Promise<Response> {
  return handleFeedbackRequest(req)
}
