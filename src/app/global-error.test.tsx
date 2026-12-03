import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import GlobalError from './global-error'

vi.mock('@/hooks/use-report-boundary-error', () => ({ useReportBoundaryError: vi.fn() }))

function makeError(): Error & { digest?: string } {
  return Object.assign(new Error('boom'), { digest: 'abc123' })
}

describe('GlobalError', () => {
  it('renders fallback', () => {
    const error = makeError()
    render(<GlobalError error={error} reset={() => {}} />)
    expect(screen.getByText('Something went wrong')).toBeInTheDocument()
  })

  it('reports the caught error', () => {
    const error = makeError()
    render(<GlobalError error={error} reset={() => {}} />)
    expect(useReportBoundaryError).toHaveBeenCalledWith(error)
  })

  it('invokes reset on retry click', async () => {
    const reset = vi.fn()
    render(<GlobalError error={makeError()} reset={reset} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
