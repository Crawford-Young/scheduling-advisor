import * as React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The question a series save that shares more asks about its upcoming sessions,
// once their number is known or cannot be: kept as they are unless the person
// says otherwise.

const { reportBoundaryError } = vi.hoisted(() => ({ reportBoundaryError: vi.fn() }))
const { fetchOpenedCount } = vi.hoisted(() => ({
  fetchOpenedCount: vi.fn<(ask: OpenedCountAsk) => Promise<number | null>>(),
}))
vi.mock('@/lib/client-error', () => ({ reportBoundaryError, sendClientError: vi.fn() }))
vi.mock('@/lib/opened-count', () => ({ fetchOpenedCount }))

import type { OpenedCountAsk } from '@/lib/opened-count'
import {
  UpcomingSharingChoice,
  UpcomingSharingSpace,
  useUpcomingSharing,
  type UpcomingSharingRequest,
} from './upcoming-sharing'

const KEEP = 'Keep them as they are'
const SHARE = 'Share them too'
const UNCOUNTED = 'Also show upcoming sessions to friends?'

const ASK: OpenedCountAsk = { seriesId: 'series-1', visibility: 'friends' }

function asks(over: Partial<UpcomingSharingRequest> = {}): UpcomingSharingRequest {
  return { opened: { visibility: 'friends' }, level: 'friends', names: [], ask: ASK, ...over }
}

/** The next counts, each settled by hand. */
function heldCounts(): ((count: number | null) => Promise<void>)[] {
  const settle: ((count: number | null) => Promise<void>)[] = []
  fetchOpenedCount.mockImplementation(
    () =>
      new Promise((resolve) => {
        settle.push((count) => act(async () => resolve(count)))
      }),
  )
  return settle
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
      <UpcomingSharingSpace sharing={sharing} />
      <output>{sharing.answer ?? 'none'}</output>
    </main>
  )
}

const answer = (): string | null => screen.getByRole('status').textContent
const radio = (name: string): HTMLElement => screen.getByRole('radio', { name })

beforeEach(() => {
  reportBoundaryError.mockClear()
  fetchOpenedCount.mockReset().mockResolvedValue(12)
})
afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('UpcomingSharingChoice', () => {
  it('asks once the number is known, and keeps unless told otherwise', async () => {
    const settle = heldCounts()
    const { container } = render(<Harness request={asks()} />)

    expect(fetchOpenedCount).toHaveBeenCalledExactlyOnceWith(ASK)
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(answer()).toBe('none')
    // Its room is kept meanwhile, for a dialog whose buttons would move.
    expect(container.querySelector('[aria-hidden="true"]')).toBeEmptyDOMElement()

    await settle[0]!(12)

    expect(container.querySelector('div[aria-hidden="true"]')).toBeNull()
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(
      'Also show 12 upcoming sessions to friends?',
    )
    expect(radio(KEEP)).toBeChecked()
    expect(answer()).toBe('keep')
    expect(screen.getByText('Sessions added later follow the series.')).toBeVisible()

    const user = userEvent.setup()
    await user.click(screen.getByText(SHARE))
    expect(radio(SHARE)).toBeChecked()
    expect(answer()).toBe('share')
    await user.click(screen.getByText(KEEP))
    expect(answer()).toBe('keep')
  })

  it('is worked by the keyboard', async () => {
    const user = userEvent.setup()
    render(<Harness request={asks()} />)
    await screen.findByRole('radiogroup')
    await user.tab()
    expect(radio(KEEP)).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(radio(SHARE)).toHaveFocus()
    await user.keyboard(' ')
    expect(answer()).toBe('share')
  })

  it('speaks of one session, and of the event it is asked from', async () => {
    fetchOpenedCount.mockResolvedValueOnce(1).mockResolvedValueOnce(3)
    const { rerender } = render(<Harness request={asks()} />)
    expect(await screen.findByRole('radio', { name: 'Keep it as it is' })).toBeChecked()
    expect(radio('Share it too')).toBeInTheDocument()

    rerender(<Harness request={asks()} includesThis />)
    expect(radio('Keep it as it is')).toBeChecked()

    rerender(<Harness request={asks()} turn={1} includesThis />)
    expect(await screen.findByText('Also show 3 upcoming sessions to friends?')).toBeInTheDocument()
    expect(radio('Keep them as they are, this event too')).toBeChecked()
  })

  it('asks nothing for a save that opens nothing', () => {
    render(<Harness request={null} />)
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(answer()).toBe('none')
    expect(fetchOpenedCount).not.toHaveBeenCalled()
  })

  it('never asks when no session would open', async () => {
    const settle = heldCounts()
    const { container } = render(<Harness request={asks()} />)
    await settle[0]!(0)
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(answer()).toBe('none')
  })

  it('asks at once, without a number, when there is nothing to count with', () => {
    render(<Harness request={asks({ ask: undefined })} />)
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(UNCOUNTED)
    expect(answer()).toBe('keep')
    expect(fetchOpenedCount).not.toHaveBeenCalled()
  })

  it.each<readonly [string, () => Promise<null>, number]>([
    ['is refused', () => Promise.resolve(null), 0],
    ['fails', () => Promise.reject(new Error('offline')), 1],
  ])('asks without a number when the count %s', async (_, count, reports) => {
    fetchOpenedCount.mockImplementation(count)
    render(<Harness request={asks()} />)
    expect(await screen.findByRole('radiogroup')).toHaveAccessibleName(UNCOUNTED)
    expect(radio(KEEP)).toBeChecked()
    expect(answer()).toBe('keep')
    expect(reportBoundaryError).toHaveBeenCalledTimes(reports)
  })

  it('starts again at "keep" when other parts open, and drops the earlier number', async () => {
    const settle = heldCounts()
    const { rerender } = render(<Harness request={asks()} />)
    await settle[0]!(9)
    await userEvent.setup().click(radio(SHARE))

    const names = ['location']
    const opened = { visibility: 'friends', locationVisible: true } as const
    rerender(<Harness request={asks({ opened, names })} />)
    expect(answer()).toBe('none')
    const all = { ...opened, descriptionVisible: true } as const
    rerender(<Harness request={asks({ opened: all, names: ['location', 'description'] })} />)
    await settle[1]!(7)
    expect(answer()).toBe('none')

    await settle[2]!(5)
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(
      'Also show 5 upcoming sessions to friends, with the location and description?',
    )
    expect(answer()).toBe('keep')
  })

  it('counts again when the save does more than it did, or on a new turn', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Harness request={asks()} />)
    await user.click(await screen.findByRole('radio', { name: SHARE }))
    rerender(<Harness request={asks({ ask: { ...ASK } })} />)
    expect(fetchOpenedCount).toHaveBeenCalledTimes(1)
    expect(answer()).toBe('share')

    const ask = { ...ASK, changesRule: true } as const
    rerender(<Harness request={asks({ ask })} />)
    expect(fetchOpenedCount).toHaveBeenLastCalledWith(ask)
    await waitFor(() => expect(answer()).toBe('keep'))
    // It may take sessions out as well, so the number is the most it can be.
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(
      'Also show up to 12 upcoming sessions to friends?',
    )

    rerender(<Harness request={asks({ ask })} turn={1} />)
    expect(fetchOpenedCount).toHaveBeenCalledTimes(3)
    await waitFor(() => expect(answer()).toBe('keep'))
  })

  it('has no violations in either theme, while it waits and once it asks', async () => {
    const settle = heldCounts()
    render(<Harness request={asks()} />)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
    await settle[0]!(4)
    screen.getByText('Also show 4 upcoming sessions to friends?')
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})
