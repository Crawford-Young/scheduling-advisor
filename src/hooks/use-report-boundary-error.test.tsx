import { StrictMode } from 'react'
import { render } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { CLIENT_ERROR_ENDPOINT } from '@/lib/client-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', () => ({ toast: { error: toastError } }))

type BoundaryError = Error & { digest?: string }

let useReportBoundaryError: typeof import('./use-report-boundary-error').useReportBoundaryError

function Boundary({ error }: { readonly error: BoundaryError }): React.JSX.Element {
  useReportBoundaryError(error)
  return <p>fallback</p>
}

function postedBodies(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(async () => {
  // The dedupe is module state; a fresh module per test keeps the tests order-independent.
  vi.resetModules()
  ;({ useReportBoundaryError } = await import('./use-report-boundary-error'))
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetchMock)
  toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useReportBoundaryError', () => {
  it('posts the caught error with its digest once, even under StrictMode', () => {
    const error = Object.assign(new Error('render failed'), { digest: '1234567890' })
    render(
      <StrictMode>
        <Boundary error={error} />
      </StrictMode>,
    )
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]?.[0]).toBe(CLIENT_ERROR_ENDPOINT)
    expect(postedBodies(fetchMock)[0]).toEqual({
      kind: 'boundary',
      message: 'render failed',
      stack: error.stack,
      digest: '1234567890',
      page: window.location.pathname,
    })
  })

  it('starts each test with a fresh page-load dedupe', () => {
    // Same message and digest as the first test: posts only because the module state was reset.
    render(<Boundary error={Object.assign(new Error('render failed'), { digest: '1234567890' })} />)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does not post again when the boundary re-renders with the same error', () => {
    const error = new Error('stable')
    const { rerender } = render(<Boundary error={error} />)
    rerender(<Boundary error={error} />)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('posts a new error the boundary catches after a reset', () => {
    const { rerender } = render(<Boundary error={new Error('first')} />)
    rerender(<Boundary error={new Error('second')} />)
    expect(postedBodies(fetchMock)).toEqual([
      expect.objectContaining({ message: 'first' }),
      expect.objectContaining({ message: 'second' }),
    ])
  })

  it('says the app was updated when an older build’s action reached the boundary (cybond-specs#49)', () => {
    render(<Boundary error={new UnrecognizedActionError('Server Action not found')} />)
    expect(toastError).toHaveBeenCalledOnce()
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    // Still reported: a stale tab after a deploy is worth counting.
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('shows no notice for any other caught error', () => {
    render(<Boundary error={new Error('render failed')} />)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('never posts during render', () => {
    renderToString(<Boundary error={new Error('server pass')} />)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never throws into the boundary when sending fails', () => {
    fetchMock.mockImplementation(() => {
      throw new TypeError('fetch is not available')
    })
    const { getByText } = render(<Boundary error={new Error('unsendable')} />)
    expect(getByText('fallback')).toBeInTheDocument()
  })
})
