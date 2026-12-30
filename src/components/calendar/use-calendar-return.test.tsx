import { fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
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
      <div role="dialog">
        <button>In the dialog</button>
      </div>
    </>
  )
}

const chip = (title: string): HTMLElement => screen.getByRole('button', { name: `9a ${title}` })

function setup(events: readonly string[]) {
  const view = render(<Month events={events} />)
  const { result } = renderHook(() => useCalendarReturn())
  render(<FollowCalendar follow={result.current.follow} view="month" anchor={ANCHOR} />)
  const redraw = (next: readonly string[], add?: boolean): void =>
    view.rerender(<Month events={next} add={add} />)
  const openDialog = (): void => screen.getByRole('button', { name: 'In the dialog' }).focus()
  const closeDialog = (): void => (document.activeElement as HTMLElement).blur()
  return { result, redraw, openDialog, closeDialog }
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
