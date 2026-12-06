'use client'

import * as React from 'react'
import { FeedbackWidget } from '@/lib/ui'
import { submitFeedback } from '@/lib/feedback-submit'

interface FeedbackReportButtonProps {
  readonly buildSha?: string
}

/** The admin "Report" button (company-ops#34). Only `FeedbackSlot` renders it. */
export function FeedbackReportButton({ buildSha }: FeedbackReportButtonProps): React.JSX.Element {
  return <FeedbackWidget onSubmit={submitFeedback} buildSha={buildSha} />
}
