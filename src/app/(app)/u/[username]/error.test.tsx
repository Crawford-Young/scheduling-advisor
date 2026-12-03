import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import ProfileError from './error'

vi.mock('@/hooks/use-report-boundary-error', () => ({ useReportBoundaryError: vi.fn() }))

function makeError(): Error & { digest?: string } {
  return Object.assign(new Error('boom'), { digest: 'abc123' })
}

afterEach(() => {
  vi.mocked(useReportBoundaryError).mockClear()
})

describe('ProfileError', () => {
  it('renders fallback', () => {
    const error = makeError()
    render(<ProfileError error={error} reset={() => {}} />)
    expect(screen.getByText('Failed to load profile')).toBeInTheDocument()
  })

  it('reports the caught error', () => {
    const error = makeError()
    render(<ProfileError error={error} reset={() => {}} />)
    expect(vi.mocked(useReportBoundaryError).mock.lastCall?.[0]).toBe(error)
  })

  it('invokes reset on retry click', async () => {
    const reset = vi.fn()
    render(<ProfileError error={makeError()} reset={reset} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
