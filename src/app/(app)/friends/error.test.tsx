import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import FriendsError from './error'

vi.mock('@/hooks/use-report-boundary-error', () => ({ useReportBoundaryError: vi.fn() }))

function makeError(): Error & { digest?: string } {
  return Object.assign(new Error('boom'), { digest: 'abc123' })
}

describe('FriendsError', () => {
  it('renders fallback', () => {
    const error = makeError()
    render(<FriendsError error={error} reset={() => {}} />)
    expect(screen.getByText('Failed to load friends')).toBeInTheDocument()
  })

  it('reports the caught error', () => {
    const error = makeError()
    render(<FriendsError error={error} reset={() => {}} />)
    expect(useReportBoundaryError).toHaveBeenCalledWith(error)
  })

  it('invokes reset on retry click', async () => {
    const reset = vi.fn()
    render(<FriendsError error={makeError()} reset={reset} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
