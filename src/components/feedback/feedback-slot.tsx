import * as React from 'react'
import { auth } from '@/auth'
import { env } from '@/env'
import { isFeedbackAdmin, isFeedbackConfigured } from '@/server/feedback'
import { FeedbackReportButton } from './feedback-report-button'

/**
 * The admin feedback widget, decided on the server: rendered only when every
 * `FEEDBACK_*` variable is set and `auth()`'s verified email is in
 * `FEEDBACK_ADMIN_EMAILS`. Identity never comes from a prop, and everyone else
 * gets no widget markup or props at all.
 */
export async function FeedbackSlot(): Promise<React.JSX.Element | null> {
  if (!isFeedbackConfigured()) return null
  const session = await auth()
  if (!isFeedbackAdmin(session?.user)) return null
  return <FeedbackReportButton buildSha={env.VERCEL_GIT_COMMIT_SHA} />
}
