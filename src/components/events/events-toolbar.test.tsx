import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EVENTS_VIEW, type EventsView } from '@/lib/events-view'
import { EventsToolbar } from './events-toolbar'
import { forgetSentView } from './sent-view'

const replaceMock = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: replaceMock }) }))

const DEBOUNCE_MS = 300
const PENDING_TTL_MS = 30_000

function view(patch: Partial<EventsView> = {}): EventsView {
  return { ...DEFAULT_EVENTS_VIEW, ...patch }
}

function search(): HTMLInputElement {
  return screen.getByRole('searchbox', { name: 'Search events' })
}

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  option: string,
): Promise<void> {
  await user.click(screen.getByRole('combobox', { name }))
  const listbox = await screen.findByRole('listbox')
  await user.click(within(listbox).getByRole('option', { name: option }))
}

beforeEach(() => {
  replaceMock.mockClear()
  forgetSentView()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('EventsToolbar', () => {
  it('shows the view it was given', () => {
    render(<EventsToolbar view={view({ q: 'run', type: 'repeating', tracking: 'untracked' })} />)
    expect(search()).toHaveValue('run')
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveTextContent('Recurring')
    expect(screen.getByRole('combobox', { name: 'Tracking' })).toHaveTextContent('Not tracked')
    // The values alone ("Date", "Name") would not say what they choose.
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveTextContent('Sort: Date')
  })

  // Sort sits with the search, so on a phone the two share a line.
  it('orders its controls search, Sort, Type, Tracking', () => {
    render(<EventsToolbar view={view()} />)
    const controls = [search(), ...screen.getAllByRole('combobox')]
    expect(controls.map((control) => control.getAttribute('aria-label'))).toEqual([
      'Search events',
      'Sort',
      'Type',
      'Tracking',
    ])
  })

  it('keeps a change still on its way when another is made', async () => {
    const user = userEvent.setup()
    render(<EventsToolbar view={view()} />)
    await choose(user, 'Type', 'Recurring')
    await choose(user, 'Sort', 'Name')
    expect(replaceMock).toHaveBeenLastCalledWith('/events?type=repeating&sort=name', {
      scroll: false,
    })
  })

  it('shows a name sort the URL holds', () => {
    render(<EventsToolbar view={view({ sort: 'name' })} />)
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveTextContent('Sort: Name')
  })

  it('searches once typing pauses, keeping an open Past and the scroll', () => {
    vi.useFakeTimers()
    render(<EventsToolbar view={view({ type: 'repeating', past: true })} />)
    fireEvent.change(search(), { target: { value: 'r' } })
    fireEvent.change(search(), { target: { value: 'run' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS - 1))
    expect(replaceMock).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(replaceMock).toHaveBeenCalledTimes(1)
    expect(replaceMock).toHaveBeenCalledWith('/events?q=run&type=repeating&past=1', {
      scroll: false,
    })
  })

  it('does not navigate when the trimmed search already matches the URL', () => {
    vi.useFakeTimers()
    render(<EventsToolbar view={view({ q: 'run' })} />)
    fireEvent.change(search(), { target: { value: 'run  ' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it('clearing the box drops the search', () => {
    vi.useFakeTimers()
    render(<EventsToolbar view={view({ q: 'run' })} />)
    fireEvent.change(search(), { target: { value: '' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    expect(replaceMock).toHaveBeenCalledWith('/events', { scroll: false })
  })

  it('keeps what is typed while its own search comes back', () => {
    vi.useFakeTimers()
    const { rerender } = render(<EventsToolbar view={view()} />)
    fireEvent.change(search(), { target: { value: 'ru' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    fireEvent.change(search(), { target: { value: 'run' } })
    rerender(<EventsToolbar view={view({ q: 'ru' })} />)
    expect(search()).toHaveValue('run')
  })

  it('takes a search changed elsewhere (Clear filters, Back)', () => {
    const { rerender } = render(<EventsToolbar view={view({ q: 'run' })} />)
    rerender(<EventsToolbar view={view()} />)
    expect(search()).toHaveValue('')
  })

  it('follows Back and Forward through searches this box sent', () => {
    vi.useFakeTimers()
    const { rerender } = render(<EventsToolbar view={view()} />)
    fireEvent.change(search(), { target: { value: 'run' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    rerender(<EventsToolbar view={view({ q: 'run' })} />)
    fireEvent.change(search(), { target: { value: 'swim' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    rerender(<EventsToolbar view={view({ q: 'swim' })} />)
    rerender(<EventsToolbar view={view({ q: 'run' })} />)
    expect(search()).toHaveValue('run')
    rerender(<EventsToolbar view={view()} />)
    expect(search()).toHaveValue('')
    rerender(<EventsToolbar view={view({ q: 'swim' })} />)
    expect(search()).toHaveValue('swim')
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS * 4))
    expect(replaceMock).toHaveBeenCalledTimes(2)
  })

  it('does not re-push a search whose earlier echo arrives late, nor clobber the box', () => {
    vi.useFakeTimers()
    const { rerender } = render(<EventsToolbar view={view()} />)
    fireEvent.change(search(), { target: { value: 'swap' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    fireEvent.change(search(), { target: { value: 'no such event' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    expect(replaceMock).toHaveBeenCalledTimes(2)
    // The slow server answers the first search after the second was sent.
    rerender(<EventsToolbar view={view({ q: 'swap' })} />)
    expect(search()).toHaveValue('no such event')
    rerender(<EventsToolbar view={view({ q: 'no such event' })} />)
    // Clear filters: the box empties and nothing pushes the old search back.
    rerender(<EventsToolbar view={view()} />)
    expect(search()).toHaveValue('')
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS * 4))
    expect(replaceMock).toHaveBeenCalledTimes(2)
  })

  it('forgets a search the URL never echoed, so the same text can be sent again', () => {
    vi.useFakeTimers()
    render(<EventsToolbar view={view()} />)
    fireEvent.change(search(), { target: { value: 'swap' } })
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    expect(replaceMock).toHaveBeenCalledTimes(1)
    // The navigation failed: the URL still holds no search, and the box keeps its text.
    act(() => vi.advanceTimersByTime(PENDING_TTL_MS))
    act(() => vi.advanceTimersByTime(DEBOUNCE_MS))
    expect(search()).toHaveValue('swap')
    expect(replaceMock).toHaveBeenCalledTimes(2)
    expect(replaceMock).toHaveBeenLastCalledWith('/events?q=swap', { scroll: false })
  })

  it('filters by type, keeping the search and an open Past', async () => {
    const user = userEvent.setup()
    render(<EventsToolbar view={view({ q: 'run', past: true })} />)
    await choose(user, 'Type', 'One-off')
    expect(replaceMock).toHaveBeenCalledWith('/events?q=run&type=one-off&past=1', {
      scroll: false,
    })
  })

  it('filters by tracking, and back to everything', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<EventsToolbar view={view()} />)
    await choose(user, 'Tracking', 'Tracked')
    expect(replaceMock).toHaveBeenLastCalledWith('/events?tracking=tracked', { scroll: false })
    rerender(<EventsToolbar view={view({ tracking: 'tracked' })} />)
    await choose(user, 'Tracking', 'Any tracking')
    expect(replaceMock).toHaveBeenLastCalledWith('/events', { scroll: false })
  })

  it('sorts by name, keeping the search, the filters and an open Past', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <EventsToolbar view={view({ q: 'run', tracking: 'tracked', past: true })} />,
    )
    await choose(user, 'Sort', 'Name')
    expect(replaceMock).toHaveBeenLastCalledWith(
      '/events?q=run&tracking=tracked&sort=name&past=1',
      { scroll: false },
    )
    rerender(<EventsToolbar view={view({ sort: 'name' })} />)
    await choose(user, 'Sort', 'Date')
    expect(replaceMock).toHaveBeenLastCalledWith('/events', { scroll: false })
  })

  it('offers only the two sorts, date first', async () => {
    const user = userEvent.setup()
    render(<EventsToolbar view={view()} />)
    await user.click(screen.getByRole('combobox', { name: 'Sort' }))
    const options = within(await screen.findByRole('listbox')).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual(['Date', 'Name'])
  })

  it('offers every type option', async () => {
    const user = userEvent.setup()
    render(<EventsToolbar view={view()} />)
    await user.click(screen.getByRole('combobox', { name: 'Type' }))
    const options = within(await screen.findByRole('listbox')).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      'All events',
      'Recurring',
      'One-off',
      'Past',
    ])
  })

  it('chooses Past as the type, keeping the rest of the view', async () => {
    const user = userEvent.setup()
    render(<EventsToolbar view={view({ tracking: 'tracked', sort: 'name' })} />)
    await choose(user, 'Type', 'Past')
    expect(replaceMock).toHaveBeenCalledWith('/events?type=past&tracking=tracked&sort=name', {
      scroll: false,
    })
  })

  it('gives every control a 44px height', () => {
    render(<EventsToolbar view={view()} />)
    expect(search()).toHaveClass('h-11')
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveClass('h-11')
    expect(screen.getByRole('combobox', { name: 'Tracking' })).toHaveClass('h-11')
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveClass('h-11')
  })

  it('wraps on phones: search and Sort on one line, the two filters in a grid under it', () => {
    render(<EventsToolbar view={view()} />)
    const toolbar = search().parentElement
    expect(toolbar).toHaveClass('flex', 'flex-wrap')
    expect(search()).toHaveClass('min-w-0', 'flex-1')
    const sort = screen.getByRole('combobox', { name: 'Sort' })
    expect(sort.parentElement).toBe(toolbar)
    expect(sort).toHaveClass('w-32', 'flex-none')
    const grid = screen.getByRole('combobox', { name: 'Type' }).parentElement
    // From sm the wrapper drops out of layout: the filters join the search's row.
    expect(grid).toHaveClass('grid', 'w-full', 'grid-cols-2', 'gap-2', 'sm:contents')
    for (const name of ['Type', 'Tracking']) {
      const filter = screen.getByRole('combobox', { name })
      expect(filter.parentElement).toBe(grid)
      expect(filter).toHaveClass('sm:flex-none')
    }
  })

  it('has no axe violations', async () => {
    const { container } = render(<EventsToolbar view={view()} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
