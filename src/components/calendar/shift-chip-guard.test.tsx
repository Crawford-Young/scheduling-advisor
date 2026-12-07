import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { guardShiftOnChips } from './shift-chip-guard'

// The library's chip is a Radix PopoverTrigger button (aria-haspopup="dialog")
// whose bubble-phase React onPointerDown reads e.shiftKey; empty grid cells
// carry data-drag-cell and read it too (Shift-drag there is bulk create).
function Harness({
  onChip,
  onCell,
  onResize,
  guarded = true,
}: {
  readonly onChip: (shiftKey: boolean, clientX: number, clientY: number) => void
  readonly onCell: (shiftKey: boolean) => void
  readonly onResize: (shiftKey: boolean) => void
  readonly guarded?: boolean
}): React.JSX.Element {
  return (
    <div data-testid="wrapper" ref={guarded ? guardShiftOnChips : undefined}>
      <div data-drag-cell="true" data-testid="cell" onPointerDown={(e) => onCell(e.shiftKey)} />
      <button
        type="button"
        aria-haspopup="dialog"
        onPointerDown={(e) => {
          const target = e.target as HTMLElement
          if (target.dataset.resize !== undefined) onResize(e.shiftKey)
          else onChip(e.shiftKey, e.clientX, e.clientY)
        }}
      >
        <span>Chip title</span>
        <div data-resize="end" data-testid="resize" />
      </button>
    </div>
  )
}

function shiftDown(target: Element): PointerEvent {
  const event = new PointerEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    shiftKey: true,
    clientX: 40,
    clientY: 120,
    pointerId: 7,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
  })
  target.dispatchEvent(event)
  return event
}

describe('guardShiftOnChips', () => {
  afterEach(cleanup)

  it('delivers a Shift press on a chip to the chip as a plain press (same position)', () => {
    const onChip = vi.fn()
    render(<Harness onChip={onChip} onCell={vi.fn()} onResize={vi.fn()} />)

    shiftDown(screen.getByText('Chip title'))

    expect(onChip).toHaveBeenCalledTimes(1)
    expect(onChip).toHaveBeenCalledWith(false, 40, 120)
  })

  it('leaves a Shift press on an empty grid cell alone (bulk create keeps Shift)', () => {
    const onCell = vi.fn()
    render(<Harness onChip={vi.fn()} onCell={onCell} onResize={vi.fn()} />)

    shiftDown(screen.getByTestId('cell'))

    expect(onCell).toHaveBeenCalledTimes(1)
    expect(onCell).toHaveBeenCalledWith(true)
  })

  it('leaves a Shift press on a resize handle alone', () => {
    const onResize = vi.fn()
    render(<Harness onChip={vi.fn()} onCell={vi.fn()} onResize={onResize} />)

    shiftDown(screen.getByTestId('resize'))

    expect(onResize).toHaveBeenCalledTimes(1)
    expect(onResize).toHaveBeenCalledWith(true)
  })

  it('leaves a press without Shift alone', () => {
    const onChip = vi.fn()
    render(<Harness onChip={onChip} onCell={vi.fn()} onResize={vi.fn()} />)

    screen.getByText('Chip title').dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        clientX: 5,
        clientY: 6,
      }),
    )

    expect(onChip).toHaveBeenCalledTimes(1)
    expect(onChip).toHaveBeenCalledWith(false, 5, 6)
  })

  it('carries a preventDefault on the plain press back to the original press', () => {
    render(<Harness onChip={vi.fn()} onCell={vi.fn()} onResize={vi.fn()} />)
    const chip = screen.getByText('Chip title')
    chip.addEventListener('pointerdown', (e) => e.preventDefault())

    const original = shiftDown(chip)

    expect(original.defaultPrevented).toBe(true)
  })

  it('stops listening when the wrapper unmounts', () => {
    const onChip = vi.fn()
    const { rerender } = render(<Harness onChip={onChip} onCell={vi.fn()} onResize={vi.fn()} />)
    rerender(<Harness onChip={onChip} onCell={vi.fn()} onResize={vi.fn()} guarded={false} />)

    shiftDown(screen.getByText('Chip title'))

    expect(onChip).toHaveBeenCalledWith(true, 40, 120)
  })

  it('does nothing for a null element', () => {
    expect(guardShiftOnChips(null)).toBeUndefined()
  })
})
