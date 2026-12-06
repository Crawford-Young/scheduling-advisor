import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { submitFeedback } from '@/lib/feedback-submit'
import { FeedbackReportButton } from './feedback-report-button'

const widgetProps = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', () => ({
  FeedbackWidget: (props: { readonly buildSha?: string }) => {
    widgetProps(props)
    return <button type="button">Report {props.buildSha}</button>
  },
}))

describe('FeedbackReportButton', () => {
  it('wires the widget to the feedback route with the build sha', () => {
    render(<FeedbackReportButton buildSha="abc123" />)
    expect(screen.getByRole('button', { name: 'Report abc123' })).toBeInTheDocument()
    expect(widgetProps).toHaveBeenCalledWith({ onSubmit: submitFeedback, buildSha: 'abc123' })
  })
})
