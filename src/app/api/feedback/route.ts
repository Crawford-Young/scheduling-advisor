import { handleFeedbackRequest } from '@/server/feedback'

// Admin-only feedback (cybond-specs#16); the logic lives in src/server/feedback.ts.
export async function POST(req: Request): Promise<Response> {
  return handleFeedbackRequest(req)
}
