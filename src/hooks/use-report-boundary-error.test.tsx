import { StrictMode } from 'react'
import { render } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLIENT_ERROR_ENDPOINT } from '@/lib/client-error'
import { useReportBoundaryError } from './use-report-boundary-error'

type BoundaryError = Error & { digest?: string }

function Boundary({ error }: { readonly error: BoundaryError }): React.JSX.Element {
  useReportBoundaryError(error)
  return <p>fallback</p>
}

function postedBodies(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetchMock)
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
