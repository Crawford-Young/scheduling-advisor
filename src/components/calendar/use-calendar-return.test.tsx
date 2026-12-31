import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CalendarView } from '@/lib/calendar-view'
import { FollowCalendar, useCalendarReturn } from './use-calendar-return'

const ANCHOR = new Date(2027, 0, 15)

interface MonthProps {
  readonly events: readonly string[]
  readonly add?: boolean
}

function Month({ events, add = true }: MonthProps): React.JSX.Element {
  return (
    <>
      <button aria-label="Choose date, January 2027">January 2027</button>
      {add && <button aria-label="Add">Add</button>}
      <div data-testid="month-calendar">
        <div role="gridcell">
          <button aria-label="Day 1">1</button>
          {events.map((title) => (
            <button key={title}>
              <span>9a </span>
              {title}
            </button>
          ))}
        </div>
      </div>
      <div role="dialog" data-state="closed">
        <button>In the dialog</button>
      </div>
    </>
  )
}

const chip = (title: string): HTMLElement => screen.getByRole('button', { name: `9a ${title}` })

function setup(events: readonly string[]) {
  const view = render(<Month events={events} />)
  const { result } = renderHook(() => useCalendarReturn())
  const followed = render(
    <FollowCalendar follow={result.current.follow} view="month" anchor={ANCHOR} />,
  )
  const show = (view: CalendarView, anchor: Date): void =>
    followed.rerender(<FollowCalendar follow={result.current.follow} view={view} anchor={anchor} />)
  const redraw = (next: readonly string[], add?: boolean): void =>
    view.rerender(<Month events={next} add={add} />)
  const dialog = (): HTMLElement => screen.getByRole('dialog')
  const openDialog = (): void => {
    dialog().dataset.state = 'open'
    screen.getByRole('button', { name: 'In the dialog' }).focus()
  }
  const closeDialog = (): void => {
    ;(document.activeElement as HTMLElement).blur()
    dialog().dataset.state = 'closed'
  }
  return { result, redraw, openDialog, closeDialog, show }
}

describe('useCalendarReturn', () => {
  afterEach(() => (document.activeElement as HTMLElement).blur())

  it('returns to the control that had focus before the dialog', () => {
    const { result, openDialog, closeDialog } = setup(['A', 'B'])
    chip('B').focus()
    openDialog()
    closeDialog()

    result.current.restore()

    expect(chip('B')).toHaveFocus()
  })

  it('finds the same event again after a redraw replaced it', () => {
    const { result, redraw } = setup(['A', 'B'])
    chip('B').focus()
    chip('B').blur()
    redraw(['A'])
    redraw(['A', 'B'])

    result.current.restore()

    expect(chip('B')).toHaveFocus()
  })

  it.each([
    ['A', 'B'],
    ['B', 'C'],
    ['C', 'B'],
  ])('after %s is gone goes to %s', (gone, next) => {
    const all = ['A', 'B', 'C']
    const { result, redraw } = setup(all)
    chip(gone).focus()
    chip(gone).blur()
    redraw(all.filter((title) => title !== gone))

    result.current.restore()

    expect(chip(next)).toHaveFocus()
  })

  it('goes to the date title when no event is left', () => {
    const { result, redraw } = setup(['A'])
    chip('A').focus()
    chip('A').blur()
    redraw([])

    result.current.restore()

    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveFocus()
  })

  it('goes to the date title when a control off the grid is gone', () => {
    const { result, redraw } = setup(['A'])
    const add = screen.getByRole('button', { name: 'Add' })
    add.focus()
    add.blur()
    redraw(['A'], false)

    result.current.restore()

    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveFocus()
  })

  it('does nothing before anything had focus, and leaves focus the person moved', () => {
    const { result } = setup(['A', 'B'])
    result.current.restore()
    expect(document.body).toHaveFocus()

    chip('A').focus()
    chip('A').blur()
    screen.getByRole('button', { name: 'Add' }).focus()
    result.current.restore()

    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus()
  })

  it('takes over a dialog close', () => {
    const { result } = setup(['A'])
    chip('A').focus()
    chip('A').blur()
    const event = new Event('close', { cancelable: true })

    result.current.onCloseAutoFocus(event)

    expect(event.defaultPrevented).toBe(true)
    expect(chip('A')).toHaveFocus()
  })
})

describe('useCalendarReturn edges', () => {
  it('notes nothing before the calendar says what it draws', () => {
    render(<Month events={['A']} />)
    const { result } = renderHook(() => useCalendarReturn())
    chip('A').focus()
    chip('A').blur()

    result.current.restore()

    expect(document.body).toHaveFocus()
  })
})

describe('useCalendarReturn and the page itself', () => {
  it('keeps the last real place when the page reports focus', () => {
    const { result } = setup(['A'])
    chip('A').focus()
    chip('A').blur()
    fireEvent.focusIn(document.body)

    result.current.restore()

    expect(chip('A')).toHaveFocus()
  })
})

describe('useCalendarReturn while a dialog is open', () => {
  it.each(['dialog', 'alertdialog'])('moves nothing under an open %s', (role) => {
    const { result, openDialog } = setup(['A'])
    chip('A').focus()
    openDialog()
    screen.getByRole('dialog').setAttribute('role', role)

    result.current.restore()

    expect(screen.getByRole('button', { name: 'In the dialog' })).toHaveFocus()
  })

  it('still moves with the chat open, which covers nothing', () => {
    const { result, openDialog } = setup(['A'])
    chip('A').focus()
    openDialog()
    const panel = screen.getByRole('dialog')
    panel.dataset.testid = 'chat-popup-panel'
    ;(document.activeElement as HTMLElement).blur()

    result.current.restore()

    expect(chip('A')).toHaveFocus()
  })
})

describe('useCalendarReturn and scrolling', () => {
  it.each([
    ['pointerDown', true],
    ['keyDown', false],
  ] as const)('after a %s focuses with preventScroll %s', (input, preventScroll) => {
    const { result } = setup(['A'])
    chip('A').focus()
    chip('A').blur()
    fireEvent[input](document.body, { key: 'Escape' })
    const focus = vi.spyOn(chip('A'), 'focus')

    result.current.restore()

    expect(focus).toHaveBeenCalledWith({ preventScroll })
  })
})

describe('useCalendarReturn after several events are deleted', () => {
  const status = (result: { readonly current: ReturnType<typeof useCalendarReturn> }) =>
    render(<p role="status">{result.current.announcement}</p>)
  const settled = (): Promise<void> =>
    act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

  it.each([
    [['B', 'C'], ['A'], 'A'],
    [['A', 'B'], ['C'], 'C'],
  ])('with %s selected goes to the nearest one left', async (gone, left, next) => {
    const { result, redraw } = setup(['A', 'B', 'C'])
    chip(gone[0]!).focus()
    chip(gone[0]!).blur()

    act(() => result.current.eventsDeleted(gone.length))
    redraw(['A', 'B', 'C'])
    await settled()
    expect(document.body).toHaveFocus()
    redraw(left)
    await settled()

    expect(chip(next)).toHaveFocus()
    status(result)
    expect(screen.getByRole('status')).toHaveTextContent('Deleted 2 events.')
  })

  it('goes to the date title when none is left, or none had focus', async () => {
    const { result, redraw } = setup(['A'])

    act(() => result.current.eventsDeleted(1))
    redraw([])
    await settled()

    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveFocus()
    status(result)
    expect(screen.getByRole('status')).toHaveTextContent('Deleted 1 event.')
  })

  it('leaves focus the person moved meanwhile', async () => {
    const { result, redraw } = setup(['A', 'B'])
    chip('A').focus()
    act(() => result.current.eventsDeleted(1))
    screen.getByRole('button', { name: 'Add' }).focus()

    redraw(['B'])
    await settled()

    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus()
  })

  it('does nothing before the calendar says what it draws', () => {
    const { result } = renderHook(() => useCalendarReturn())

    act(() => result.current.eventsDeleted(2))

    expect(document.body).toHaveFocus()
  })
})

describe('useCalendarReturn from a chip action', () => {
  it('goes to the neighbor when the event it belonged to is gone', () => {
    const week = (events: readonly string[]): React.JSX.Element => (
      <div data-testid="week-calendar">
        <button aria-pressed="false">Tue 6</button>
        <div data-chip-layer="">
          {events.map((title) => (
            <div key={title}>
              <button>{title}</button>
              <button aria-label="Quick delete">{`x ${title}`}</button>
            </div>
          ))}
        </div>
      </div>
    )
    const view = render(week(['A', 'B', 'C']))
    const { result } = renderHook(() => useCalendarReturn())
    render(<FollowCalendar follow={result.current.follow} view="day" anchor={ANCHOR} />)
    const action = screen.getAllByRole('button', { name: 'Quick delete' })[1]!
    action.focus()
    action.blur()
    view.rerender(week(['A', 'C']))

    result.current.restore()

    expect(screen.getByRole('button', { name: 'C' })).toHaveFocus()
  })
})

const later = (): Promise<void> => act(() => new Promise<void>((done) => setTimeout(done, 0)))

describe('useCalendarReturn where the person is working', () => {
  it.each([
    ['the chat panel', { 'data-testid': 'chat-popup-panel', role: 'dialog' }],
    ['an open menu', { role: 'menu', 'data-state': 'open' }],
  ])('leaves focus inside %s', (_where, attributes) => {
    const { result } = setup(['A'])
    chip('A').focus()
    const box = document.body.appendChild(document.createElement('div'))
    for (const [name, value] of Object.entries(attributes)) box.setAttribute(name, value)
    const inside = box.appendChild(document.createElement('textarea'))
    inside.focus()

    result.current.restore()

    expect(inside).toHaveFocus()
    box.remove()
  })
})

describe('useCalendarReturn stops waiting for a delete', () => {
  afterEach(() => (document.activeElement as HTMLElement).blur())

  it.each([
    ['the view', 'week', ANCHOR],
    ['the date', 'month', new Date(2027, 1, 15)],
  ] as const)('once %s changes', async (_what, view, anchor) => {
    const { result, redraw, show } = setup(['A', 'B'])
    act(() => result.current.eventsDeleted(1))

    show(view, anchor)
    redraw(['B'])
    await later()

    expect(document.body).toHaveFocus()
  })

  it('goes on waiting through a redraw of the same view and date', async () => {
    const { result, redraw, show } = setup(['A', 'B'])
    act(() => result.current.eventsDeleted(1))

    show('month', new Date(ANCHOR))
    redraw(['B'])
    await later()

    expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveFocus()
  })

  it('after a few seconds', async () => {
    vi.useFakeTimers()
    const { result, redraw } = setup(['A', 'B'])
    act(() => result.current.eventsDeleted(1))

    await act(() => vi.advanceTimersByTimeAsync(10_000))
    redraw(['B'])
    await act(() => vi.advanceTimersByTimeAsync(10))
    vi.useRealTimers()
    await later()

    expect(document.body).toHaveFocus()
  })
})

describe('useCalendarReturn after a refused delete', () => {
  afterEach(() => (document.activeElement as HTMLElement).blur())

  function refuse() {
    const page = setup(['A', 'B', 'C'])
    chip('B').focus()
    const refused = page.result.current.holdDeleted()
    chip('B').blur()
    page.redraw(['A', 'C'])
    page.result.current.restore()
    expect(chip('C')).toHaveFocus()
    return { ...page, refused }
  }

  it('goes back to the event once it is drawn again', async () => {
    const { refused, redraw } = refuse()

    act(() => refused())
    // A change that does not bring it back.
    redraw(['A', 'C', 'D'])
    await later()
    expect(chip('C')).toHaveFocus()
    redraw(['A', 'B', 'C'])
    await later()

    expect(chip('B')).toHaveFocus()
  })

  it('goes to it when focus had fallen', async () => {
    const { refused, redraw } = refuse()
    chip('C').blur()

    act(() => refused())
    redraw(['A', 'B', 'C'])
    await later()

    expect(chip('B')).toHaveFocus()
  })

  it('leaves focus the person moved', async () => {
    const { refused, redraw } = refuse()
    screen.getByRole('button', { name: 'Add' }).focus()

    act(() => refused())
    redraw(['A', 'B', 'C'])
    await later()

    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus()
  })

  it('moves nothing under an open dialog', async () => {
    const { refused, redraw, openDialog } = refuse()
    openDialog()

    act(() => refused())
    redraw(['A', 'B', 'C'])
    await later()

    expect(screen.getByRole('button', { name: 'In the dialog' })).toHaveFocus()
  })

  it('does nothing when what asked was not an event', async () => {
    const { result, redraw } = setup(['A'])
    screen.getByRole('button', { name: 'Add' }).focus()
    const refused = result.current.holdDeleted()

    act(() => refused())
    redraw(['A', 'B'])
    await later()

    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus()
  })
})
