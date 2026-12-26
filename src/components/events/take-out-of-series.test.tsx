import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { toast } from '@/lib/ui'
import { takeOutOfSeries } from '@/server/actions/series-added'
import { TakeOutOfSeriesButton } from './take-out-of-series'

const refreshMock = vi.fn()
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/series-added', () => ({ takeOutOfSeries: vi.fn() }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: vi.fn(), success: vi.fn() },
}))

const EVENT_ID = '00000000-0000-4000-8000-000000000001'
const NAME = 'Take out of series: Park loop'

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(takeOutOfSeries).mockResolvedValue({ data: { eventId: EVENT_ID } })
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

/** The series' row as the Events list draws it, the added event's line in or gone. */
function Row({ listed }: { readonly listed: boolean }): React.JSX.Element {
  return (
    <main>
      <ul>
        <li>
          <button aria-controls="run-events">Events, Run</button>
          <div id="run-events">
            <ul>
              {listed && (
                <li>
                  <TakeOutOfSeriesButton eventId={EVENT_ID} title="Park loop" seriesTitle="Run" />
                </li>
              )}
            </ul>
          </div>
        </li>
      </ul>
    </main>
  )
}

const button = (): HTMLElement => screen.getByRole('button', { name: NAME })

describe('TakeOutOfSeriesButton', () => {
  it('takes the event out, and focus goes to the series’ button as the line leaves', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Row listed />)
    await user.click(button())

    expect(takeOutOfSeries).toHaveBeenCalledExactlyOnceWith({ eventId: EVENT_ID })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Taken out of “Run”'))
    expect(refreshMock).toHaveBeenCalledOnce()
    rerender(<Row listed={false} />)
    expect(screen.getByRole('button', { name: 'Events, Run' })).toHaveFocus()
  })

  it('leaves focus where the person moved it', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <>
        <input aria-label="Search" />
        <Row listed />
      </>,
    )
    await user.click(button())
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    screen.getByRole('textbox').focus()
    rerender(
      <>
        <input aria-label="Search" />
        <Row listed={false} />
      </>,
    )
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it('works outside a series’ row, with nowhere to send focus', async () => {
    const user = userEvent.setup()
    const { unmount } = render(
      <TakeOutOfSeriesButton eventId={EVENT_ID} title="Park loop" seriesTitle="Run" />,
    )
    await user.click(button())
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    unmount()
    expect(document.body).toHaveFocus()
  })

  it.each([
    ['the reason given', () => Promise.resolve({ error: 'Not found' }), 'Not found'],
    [
      'a plain line when it fails',
      () => Promise.reject(new Error('offline')),
      'Could not take this event out.',
    ],
  ])('shows %s and keeps the button and its focus', async (_, answer, text) => {
    vi.mocked(takeOutOfSeries).mockImplementationOnce(answer)
    const user = userEvent.setup()
    render(<Row listed />)
    await user.click(button())

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(text))
    expect(refreshMock).not.toHaveBeenCalled()
    expect(button()).toHaveFocus()
  })

  it('shows only the update notice on an older build', async () => {
    vi.mocked(takeOutOfSeries).mockRejectedValueOnce(new UnrecognizedActionError('gone'))
    const user = userEvent.setup()
    render(<Row listed />)
    await user.click(button())
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    expect(vi.mocked(toast.error).mock.calls[0]![0]).toBe(STALE_BUILD_NOTICE)
  })

  it('sends one request while one runs', async () => {
    let land: (value: { data: { eventId: string } }) => void = () => undefined
    vi.mocked(takeOutOfSeries).mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    const user = userEvent.setup()
    render(<Row listed />)
    await user.click(button())
    expect(button()).toHaveAttribute('aria-disabled', 'true')
    await user.click(button())
    expect(takeOutOfSeries).toHaveBeenCalledOnce()
    land({ data: { eventId: EVENT_ID } })
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
  })

  it('is a 44px target with no accessibility violations in either theme', async () => {
    const { container } = render(<Row listed />)
    expect(button()).toHaveClass('min-h-11')
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(container)).toHaveNoViolations()
    }
  })
})
