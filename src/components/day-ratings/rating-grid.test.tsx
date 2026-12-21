import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { RatingGrid } from './rating-grid'
import { gridCellProps } from './rating-styles'

interface GridProps {
  readonly scroll?: boolean
  readonly hint?: string
  readonly onActivate?: (cell: HTMLElement) => void
}

// A 3 x 3 grid with a hole at row 2, column 2 (a day after today). Row 1's
// cells can be activated (opened); the others only read out.
function Grid({ scroll = false, hint, onActivate }: GridProps): React.JSX.Element {
  return (
    <>
      <p id="summary">Nine days</p>
      <RatingGrid
        label="Test days"
        describedBy="summary"
        scroll={scroll}
        hint={hint}
        onActivate={onActivate}
        aside={<span data-testid="aside" aria-hidden="true" />}
        header={<span data-testid="header" aria-hidden="true" />}
      >
        {[0, 1, 2].map((row) => (
          <div role="row" key={row}>
            {[0, 1, 2].map((col) =>
              row === 2 && col === 2 ? (
                <div role="gridcell" key={col} />
              ) : (
                <div
                  role="gridcell"
                  key={col}
                  aria-label={`r${row}c${col}`}
                  data-activate={row === 1 ? '' : undefined}
                  {...gridCellProps(row, col, row === 1 && col === 1)}
                />
              ),
            )}
          </div>
        ))}
      </RatingGrid>
    </>
  )
}

function cell(name: string): HTMLElement {
  return screen.getByRole('gridcell', { name })
}

describe('RatingGrid', () => {
  it('is a named grid described by its summary', () => {
    render(<Grid />)
    const grid = screen.getByRole('grid', { name: 'Test days' })
    expect(grid).toHaveAttribute('aria-describedby', 'summary')
  })

  it('has one tab stop, the cell marked current', () => {
    render(<Grid />)
    const stops = screen.getAllByRole('gridcell').filter((c) => c.tabIndex === 0)
    expect(stops).toEqual([cell('r1c1')])
    expect(cell('r0c0')).toHaveAttribute('tabindex', '-1')
  })

  it('moves focus and the tab stop with the arrow keys', async () => {
    const user = userEvent.setup()
    render(<Grid />)
    await user.tab()
    expect(cell('r1c1')).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(cell('r1c2')).toHaveFocus()
    expect(cell('r1c2')).toHaveAttribute('tabindex', '0')
    expect(cell('r1c1')).toHaveAttribute('tabindex', '-1')
    await user.keyboard('{ArrowUp}')
    expect(cell('r0c2')).toHaveFocus()
    await user.keyboard('{ArrowLeft}{ArrowDown}{ArrowDown}')
    expect(cell('r2c1')).toHaveFocus()
  })

  it('stays put at an edge or in front of a hole', async () => {
    const user = userEvent.setup()
    render(<Grid />)
    await user.tab()
    await user.keyboard('{ArrowRight}{ArrowRight}')
    expect(cell('r1c2')).toHaveFocus()
    // Row 2, column 2 is a hole: no cell to land on.
    await user.keyboard('{ArrowDown}')
    expect(cell('r1c2')).toHaveFocus()
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(cell('r0c2')).toHaveFocus()
  })

  it('Home and End go to the first and last cell of the row', async () => {
    const user = userEvent.setup()
    render(<Grid />)
    await user.tab()
    await user.keyboard('{End}')
    expect(cell('r1c2')).toHaveFocus()
    await user.keyboard('{Home}')
    expect(cell('r1c0')).toHaveFocus()
    await user.keyboard('{ArrowDown}{End}')
    expect(cell('r2c1')).toHaveFocus()
  })

  it('stops an arrow from scrolling the page, but leaves Tab and other keys alone', () => {
    render(<Grid />)
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    })
    cell('r0c0').dispatchEvent(right)
    expect(right.defaultPrevented).toBe(true)
    const edge = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
    cell('r0c0').dispatchEvent(edge)
    expect(edge.defaultPrevented).toBe(true)
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    cell('r0c0').dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
  })

  it('ignores keys from anything that is not a cell', () => {
    render(<Grid />)
    const grid = screen.getByRole('grid')
    const key = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    grid.dispatchEvent(key)
    expect(key.defaultPrevented).toBe(false)
  })

  it('reads the focused or tapped cell aloud in a visible line, a hint before that', () => {
    render(<Grid />)
    const readout = screen.getByText('Tap or focus a square to read its day.')
    expect(readout).toHaveAttribute('aria-hidden', 'true')
    fireEvent.click(cell('r0c1'))
    fireEvent.focus(cell('r0c1'))
    expect(readout).toHaveTextContent('r0c1')
    expect(cell('r0c1')).toHaveAttribute('tabindex', '0')
    expect(cell('r1c1')).toHaveAttribute('tabindex', '-1')
  })

  it('shows a given hint in place of the default one', () => {
    render(<Grid hint="Tap a day to rate it." />)
    expect(screen.getByText('Tap a day to rate it.')).toHaveAttribute('aria-hidden', 'true')
  })

  it('activates a marked cell on a tap, Enter or Space, and nothing else', async () => {
    const user = userEvent.setup()
    const onActivate = vi.fn()
    render(<Grid onActivate={onActivate} />)
    await user.click(cell('r1c0'))
    expect(onActivate).toHaveBeenLastCalledWith(cell('r1c0'))
    await user.keyboard('{ArrowRight}{Enter}')
    expect(onActivate).toHaveBeenLastCalledWith(cell('r1c1'))
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    cell('r1c1').dispatchEvent(space)
    // Space would scroll the page; the cell takes it instead.
    expect(space.defaultPrevented).toBe(true)
    expect(onActivate).toHaveBeenCalledTimes(3)

    // An unmarked (view-only) cell, a key that is not Enter or Space, the grid itself.
    await user.click(cell('r0c0'))
    await user.keyboard('{Enter}')
    const other = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
    cell('r1c1').dispatchEvent(other)
    expect(other.defaultPrevented).toBe(false)
    fireEvent.click(screen.getByRole('grid'))
    expect(onActivate).toHaveBeenCalledTimes(3)
  })

  it('leaves Enter and taps alone with no onActivate', () => {
    render(<Grid />)
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    cell('r1c0').dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(false)
    fireEvent.click(cell('r1c0'))
  })

  it('ignores focus that lands on the grid itself', () => {
    render(<Grid />)
    fireEvent.focus(screen.getByRole('grid'))
    expect(screen.getByText('Tap or focus a square to read its day.')).toBeInTheDocument()
  })

  it('scrolls a sideways scroller to its end on mount, so today is in view', () => {
    // happy-dom does no layout: shadow the two metrics on HTMLElement for this
    // test only (deleting the own properties restores the inherited ones).
    let scrolled = -1
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get: () => 640,
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', {
      configurable: true,
      get: () => scrolled,
      set: (value: number) => {
        scrolled = value
      },
    })
    try {
      render(<Grid scroll />)
      expect(scrolled).toBe(640)
      // The scroller is positioned, so an sr-only box inside cannot escape it,
      // and the header scrolls with the grid while the aside stays outside.
      const scroller = screen.getByRole('grid').parentElement!
      expect(scroller).toHaveClass('relative', 'overflow-x-auto')
      expect(scroller).toContainElement(screen.getByTestId('header'))
      expect(scroller).not.toContainElement(screen.getByTestId('aside'))
    } finally {
      delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth
      delete (HTMLElement.prototype as { scrollLeft?: number }).scrollLeft
    }
  })

  it('leaves a sideways scroller at its start when told not to open at the end', () => {
    let scrolled = 0
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get: () => 640,
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', {
      configurable: true,
      get: () => scrolled,
      set: (value: number) => {
        scrolled = value
      },
    })
    try {
      render(
        <RatingGrid label="Test days" describedBy="summary" scroll startAtEnd={false}>
          <div role="row" />
        </RatingGrid>,
      )
      expect(scrolled).toBe(0)
      expect(screen.getByRole('grid').parentElement).toHaveClass('overflow-x-auto')
    } finally {
      delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth
      delete (HTMLElement.prototype as { scrollLeft?: number }).scrollLeft
    }
  })

  it('does not scroll, or scroll sideways, unless asked', () => {
    render(<Grid />)
    const box = screen.getByRole('grid').parentElement!
    expect(box).not.toHaveClass('overflow-x-auto')
    expect(box).not.toHaveAttribute('data-grid-scroller')
  })

  it('has no axe violations', async () => {
    const { container } = render(<Grid />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
