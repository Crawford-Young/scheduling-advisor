'use client'

import * as React from 'react'
import { Bug } from 'lucide-react'
import { Button, FeedbackWidget } from '@/lib/ui'
import { submitFeedback } from '@/lib/feedback-submit'
import { captureReportScreenshot } from '@/lib/feedback-screenshot'

interface FeedbackReportButtonProps {
  readonly buildSha?: string
}

/**
 * The admin "Report" button (cybond-specs#16). Only `FeedbackSlot` renders it.
 * The library's own trigger, except that below md the label is screen-reader
 * only and the button a 44px icon square, so the top bar's search keeps the
 * room on a phone (cybond-specs#18); the name stays "Report". The screenshot
 * leaves cross-origin images out and logs why a capture failed (#673).
 */
export function FeedbackReportButton({ buildSha }: FeedbackReportButtonProps): React.JSX.Element {
  return (
    <FeedbackWidget
      onSubmit={submitFeedback}
      captureScreenshot={captureReportScreenshot}
      buildSha={buildSha}
      renderTrigger={({ capturing, triggerProps }) => (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="gap-2 max-md:size-11 max-md:p-0"
          {...triggerProps}
        >
          <Bug aria-hidden="true" className="size-4" />
          <span className="max-md:sr-only">{capturing ? 'Capturing…' : 'Report'}</span>
        </Button>
      )}
    />
  )
}
