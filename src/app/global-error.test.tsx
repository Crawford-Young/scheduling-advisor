import { act, render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { noticeActionError, STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import GlobalError from './global-error'

vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-geist-sans' }),
  Geist_Mono: () => ({ variable: 'font-geist-mono' }),
}))

vi.mock('@/hooks/use-report-boundary-error', () => ({ useReportBoundaryError: vi.fn() }))

function makeError(): Error & { digest?: string } {
  return Object.assign(new Error('boom'), { digest: 'abc123' })
}

afterEach(() => {
  vi.mocked(useReportBoundaryError).mockClear()
  window.localStorage.clear()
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

  // It replaces the root layout, and with it the ThemeProvider and the font classes.
  it.each(['light', 'dark'])('takes the stored %s theme and the fonts', (theme) => {
    window.localStorage.setItem('theme', theme)
    render(<GlobalError error={makeError()} reset={() => {}} />, { container: document })
    expect(document.documentElement).toHaveClass(theme, 'font-geist-sans', 'font-geist-mono')
    expect(document.documentElement).not.toHaveClass(theme === 'dark' ? 'light' : 'dark')
    expect(document.documentElement.style.colorScheme).toBe(theme)
  })

  it('is dark on the server, the theme of someone who never chose one', () => {
    const html = renderToStaticMarkup(<GlobalError error={makeError()} reset={() => {}} />)
    expect(html).toMatch(/^<html[^>]*class="[^"]*\bdark\b/)
  })

  it('invokes reset on retry click', async () => {
    const reset = vi.fn()
    render(<GlobalError error={makeError()} reset={reset} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
