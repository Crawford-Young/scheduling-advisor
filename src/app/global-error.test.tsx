import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { noticeActionError, STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import GlobalError from './global-error'

vi.mock('@/hooks/use-report-boundary-error', () => ({ useReportBoundaryError: vi.fn() }))

function makeError(): Error & { digest?: string } {
  return Object.assign(new Error('boom'), { digest: 'abc123' })
}

afterEach(() => {
  vi.mocked(useReportBoundaryError).mockClear()
})

describe('GlobalError', () => {
  it('renders fallback', () => {
    const error = makeError()
    render(<GlobalError error={error} reset={() => {}} />)
    expect(screen.getByText('Something went wrong')).toBeInTheDocument()
  })

  it('reports the caught error', () => {
    const error = makeError()
    render(<GlobalError error={error} reset={() => {}} />)
    expect(vi.mocked(useReportBoundaryError).mock.lastCall?.[0]).toBe(error)
  })

  it('shows the update notice, as it replaces the root layout and its Toaster (cybond-specs#49)', async () => {
    render(<GlobalError error={makeError()} reset={() => {}} />)
    act(() => {
      noticeActionError(new UnrecognizedActionError('Server Action not found'))
    })
    expect(await screen.findByText(STALE_BUILD_NOTICE)).toBeInTheDocument()
  })

  it('invokes reset on retry click', async () => {
    const reset = vi.fn()
    render(<GlobalError error={makeError()} reset={reset} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
