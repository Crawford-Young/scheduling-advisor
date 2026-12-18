import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { submitFeedback } from '@/lib/feedback-submit'
import { captureViewportScreenshot } from '@/lib/feedback-screenshot'
import { FeedbackReportButton } from './feedback-report-button'

interface TriggerContext {
  readonly open: () => void
  readonly capturing: boolean
  readonly triggerProps: Readonly<Record<string, unknown>>
}

interface WidgetProps {
  readonly onSubmit: unknown
  readonly buildSha?: string
  readonly renderTrigger?: (ctx: TriggerContext) => React.ReactNode
}

const widgetProps = vi.hoisted(() => vi.fn())
const capturing = vi.hoisted(() => ({ value: false }))
const open = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', async () => {
  const { Button } = await vi.importActual<typeof import('@/lib/ui')>('@/lib/ui')
  return {
    Button,
    FeedbackWidget: (props: WidgetProps) => {
      widgetProps(props)
      return (
        <>
          {props.renderTrigger?.({
            open,
            capturing: capturing.value,
            triggerProps: {
              onClick: open,
              disabled: capturing.value,
              'aria-busy': capturing.value,
              'aria-haspopup': 'dialog',
              'data-feedback-widget': '',
            },
          })}
        </>
      )
    },
  }
})

describe('FeedbackReportButton', () => {
  it('wires the widget to the feedback route with the build sha, the trimmed capture and its own trigger', () => {
    capturing.value = false
    render(<FeedbackReportButton buildSha="abc123" />)
    expect(widgetProps).toHaveBeenCalledWith({
      onSubmit: submitFeedback,
      buildSha: 'abc123',
      captureScreenshot: captureViewportScreenshot,
      renderTrigger: expect.any(Function),
    })
  })

  it('keeps the name "Report" while the label hides below md, at 44px there', () => {
    capturing.value = false
    render(<FeedbackReportButton />)
    const button = screen.getByRole('button', { name: 'Report' })
    expect(button).toHaveAttribute('aria-haspopup', 'dialog')
    expect(button).toHaveAttribute('data-feedback-widget', '')
    expect(button).toHaveAttribute('aria-busy', 'false')
    expect(button).toBeEnabled()
    expect(button).toHaveClass('max-md:size-11', 'max-md:p-0')
    expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('Report')).toHaveClass('max-md:sr-only')
    button.click()
    expect(open).toHaveBeenCalledOnce()
  })

  it('reads "Capturing…" and is busy while the screenshot renders', () => {
    capturing.value = true
    render(<FeedbackReportButton />)
    const button = screen.getByRole('button', { name: 'Capturing…' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByText('Capturing…')).toHaveClass('max-md:sr-only')
  })
})
