import * as React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The question a series save that shares more asks about its upcoming sessions:
// kept as they are unless the person says otherwise, with or without a count.

const { reportBoundaryError } = vi.hoisted(() => ({ reportBoundaryError: vi.fn() }))
vi.mock('@/lib/client-error', () => ({ reportBoundaryError, sendClientError: vi.fn() }))

import {
  UpcomingSharingChoice,
  useUpcomingSharing,
  type UpcomingSharingRequest,
} from './upcoming-sharing'

type Counted = Awaited<ReturnType<NonNullable<UpcomingSharingRequest['count']>>>

const KEEP = 'Keep them as they are'
const SHARE = 'Share them too'
const UNCOUNTED = 'Also show upcoming sessions to friends?'

const counted = (count: number) => async (): Promise<Counted> => ({ data: { count } })

function asks(over: Partial<UpcomingSharingRequest> = {}): UpcomingSharingRequest {
  return { opened: { visibility: 'friends' }, level: 'friends', names: [], ...over }
}

interface HarnessProps {
  readonly request: UpcomingSharingRequest | null
  readonly turn?: number
  readonly includesThis?: boolean
}

function Harness({ request, turn, includesThis }: HarnessProps): React.JSX.Element {
  const sharing = useUpcomingSharing(request, turn)
  return (
    <main>
      <p id="question">{sharing.question}</p>
      <UpcomingSharingChoice sharing={sharing} labelledBy="question" includesThis={includesThis} />
      <output>{sharing.answer ?? 'none'}</output>
    </main>
  )
}

const answer = (): string | null => screen.getByRole('status').textContent
const radio = (name: string): HTMLElement => screen.getByRole('radio', { name })

beforeEach(() => reportBoundaryError.mockClear())
afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('UpcomingSharingChoice', () => {
  it('asks at once, names the number when it comes, and keeps unless told otherwise', async () => {
    let settle: (result: Counted) => void = () => undefined
    const count = vi.fn(() => new Promise<Counted>((resolve) => (settle = resolve)))
    render(<Harness request={asks({ count })} />)

    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(UNCOUNTED)
    expect(radio(KEEP)).toBeChecked()
    expect(answer()).toBe('keep')
    expect(count).toHaveBeenCalledTimes(1)

    await act(async () => settle({ data: { count: 12 } }))

    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(
      'Also show 12 upcoming sessions to friends?',
    )
    expect(screen.getByText('Sessions added later follow the series.')).toBeVisible()
    await userEvent.setup().click(screen.getByText(SHARE))
    expect(radio(SHARE)).toBeChecked()
    expect(answer()).toBe('share')
  })

  it('is worked by the keyboard', async () => {
    const user = userEvent.setup()
    render(<Harness request={asks({ count: counted(2) })} />)
    await user.tab()
    expect(radio(KEEP)).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(radio(SHARE)).toHaveFocus()
    await user.keyboard(' ')
    expect(answer()).toBe('share')
  })

  it('speaks of one session, and of the event it is asked from', async () => {
    const { rerender } = render(<Harness request={asks({ count: counted(1) })} />)
    expect(await screen.findByRole('radio', { name: 'Keep it as it is' })).toBeChecked()
    expect(radio('Share it too')).toBeInTheDocument()

    rerender(<Harness request={asks({ count: counted(1) })} includesThis />)
    expect(radio('Keep it as it is')).toBeChecked()

    rerender(<Harness request={asks({ count: counted(3) })} turn={1} includesThis />)
    expect(await screen.findByText('Also show 3 upcoming sessions to friends?')).toBeInTheDocument()
    expect(radio('Keep them as they are, this event too')).toBeChecked()
  })

  it('asks nothing for a save that opens nothing, or finds no session to open', async () => {
    const { rerender } = render(<Harness request={null} />)
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(answer()).toBe('none')

    rerender(<Harness request={asks({ count: counted(0) })} />)
    await waitFor(() => expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument())
    expect(answer()).toBe('none')
  })

  it.each<readonly [string, UpcomingSharingRequest['count'], number]>([
    ['cannot be asked for', undefined, 0],
    ['is refused', async () => ({ error: 'Too many requests' }), 0],
    ['fails', () => Promise.reject(new Error('offline')), 1],
  ])('asks without a number when the count %s', async (_, count, reports) => {
    render(<Harness request={asks({ count })} />)
    await act(async () => undefined)
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(UNCOUNTED)
    expect(radio(KEEP)).toBeChecked()
    expect(answer()).toBe('keep')
    expect(reportBoundaryError).toHaveBeenCalledTimes(reports)
  })

  it('starts again at "keep" when other parts open, and drops the earlier number', async () => {
    const user = userEvent.setup()
    let late: (result: Counted) => void = () => undefined
    const slow = (): Promise<Counted> => new Promise((resolve) => (late = resolve))
    const { rerender } = render(<Harness request={asks({ count: slow })} />)
    await user.click(radio(SHARE))

    const wider = asks({
      opened: { visibility: 'friends', locationVisible: true },
      names: ['location'],
      count: counted(5),
    })
    rerender(<Harness request={wider} />)
    expect(answer()).toBe('keep')
    await act(async () => late({ data: { count: 9 } }))

    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(
      'Also show 5 upcoming sessions to friends, with the location?',
    )
  })

  it('counts again, and starts again, for a new turn of the same question', async () => {
    const user = userEvent.setup()
    const count = vi.fn(counted(4))
    const { rerender } = render(<Harness request={asks({ count })} />)
    await user.click(radio(SHARE))
    rerender(<Harness request={asks({ count })} />)
    expect(count).toHaveBeenCalledTimes(1)
    expect(answer()).toBe('share')

    rerender(<Harness request={asks({ count })} turn={1} />)
    expect(answer()).toBe('keep')
    await waitFor(() => expect(count).toHaveBeenCalledTimes(2))
  })

  it('has no violations in either theme', async () => {
    render(<Harness request={asks({ count: counted(4) })} />)
    await screen.findByText('Also show 4 upcoming sessions to friends?')
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})
