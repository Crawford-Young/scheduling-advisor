import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import TemplatesError from './error'

vi.mock('@/hooks/use-report-boundary-error', () => ({ useReportBoundaryError: vi.fn() }))

function makeError(): Error & { digest?: string } {
  return Object.assign(new Error('boom'), { digest: 'abc123' })
}

afterEach(() => {
  vi.mocked(useReportBoundaryError).mockClear()
})

describe('TemplatesError', () => {
  it('renders fallback', () => {
    const error = makeError()
    render(<TemplatesError error={error} reset={() => {}} />)
    expect(screen.getByText('Failed to load templates')).toBeInTheDocument()
  })

  it('reports the caught error', () => {
    const error = makeError()
    render(<TemplatesError error={error} reset={() => {}} />)
    expect(vi.mocked(useReportBoundaryError).mock.lastCall?.[0]).toBe(error)
  })

  it('invokes reset on retry click', async () => {
    const reset = vi.fn()
    render(<TemplatesError error={makeError()} reset={reset} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
