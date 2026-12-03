import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET_READY_SEGMENT, type TimerSegment } from '@/lib/session-timer'
import { ItemTimerPanel, TimerLauncher, type NextTimedItem } from './item-timer'

const LEFT: TimerSegment = { label: 'Left side', seconds: 30, kind: 'work' }
const SWITCH: TimerSegment = { label: 'Switch sides', seconds: 5, kind: 'switch' }
const RIGHT: TimerSegment = { label: 'Right side', seconds: 30, kind: 'work' }
const SEGMENTS: readonly TimerSegment[] = [LEFT, SWITCH, RIGHT]

interface PanelOverrides {
  readonly nextItem?: NextTimedItem | null
}

function renderPanel(overrides: PanelOverrides = {}) {
  const props = {
    onActivate: vi.fn(),
    onSegmentChange: vi.fn(),
    onDone: vi.fn(),
  }
  render(
    <ItemTimerPanel
      itemName="Side plank"
      segments={SEGMENTS}
      nextItem={overrides.nextItem ?? null}
      {...props}
    />,
  )
  return props
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

function clock(): HTMLElement {
  return screen.getByRole('timer')
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TimerLauncher', () => {
  it('shows the total time and a Start button named for the item', () => {
    const onStart = vi.fn()
    render(<TimerLauncher itemName="Wall sit" totalSeconds={80} onStart={onStart} />)

    expect(screen.getByText('1:20')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })
})

describe('ItemTimerPanel', () => {
  it('starts counting in as soon as it opens, with focus on Pause', () => {
    renderPanel()
    expect(screen.getByRole('group', { name: 'Timer, Side plank' })).toBeInTheDocument()
    expect(screen.getByText('Get ready')).toBeInTheDocument()
    expect(clock()).toHaveTextContent('0:05')
    expect(screen.getByRole('button', { name: 'Pause timer, Side plank' })).toHaveFocus()
  })

  it('keeps the ticking clock out of the live announcements', () => {
    renderPanel()
    expect(clock()).toHaveAttribute('aria-live', 'off')
  })

  it('counts down, moves through segments and reports each change', () => {
    const { onSegmentChange } = renderPanel()
    advance(5000)
    expect(screen.getByText('Left side')).toBeInTheDocument()
    expect(clock()).toHaveTextContent('0:30')
    expect(onSegmentChange).toHaveBeenCalledWith(GET_READY_SEGMENT, LEFT)

    advance(12_000)
    expect(clock()).toHaveTextContent('0:18')
    expect(screen.getByRole('progressbar', { name: 'Timer progress, Side plank' })).toHaveAttribute(
      'aria-valuenow',
      '24',
    )
  })

  it('highlights the switch-sides cue', () => {
    renderPanel()
    const panel = screen.getByRole('group', { name: 'Timer, Side plank' })
    expect(panel).not.toHaveClass('bg-accent-subtle')

    advance(35_000)

    expect(screen.getByText('Switch sides')).toBeInTheDocument()
    expect(panel).toHaveClass('bg-accent-subtle', 'text-accent-subtle-foreground')

    advance(5000)
    expect(panel).not.toHaveClass('bg-accent-subtle')
  })

  it('pauses and resumes, marking the label while paused', () => {
    const { onActivate } = renderPanel()
    advance(7000)

    fireEvent.click(screen.getByRole('button', { name: 'Pause timer, Side plank' }))
    expect(screen.getByText('Left side (paused)')).toBeInTheDocument()
    expect(onActivate).not.toHaveBeenCalled()
    const frozen = clock().textContent
    advance(4000)
    expect(clock().textContent).toBe(frozen)

    fireEvent.click(screen.getByRole('button', { name: 'Resume timer, Side plank' }))
    // Resuming is a start: the click unlocks audio again.
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Left side')).toBeInTheDocument()
  })

  it('skips to the next segment', () => {
    const { onSegmentChange } = renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Next segment, Side plank' }))

    expect(screen.getByText('Left side')).toBeInTheDocument()
    expect(onSegmentChange).toHaveBeenCalledWith(GET_READY_SEGMENT, LEFT)
  })

  it('resets to the full time, ready to start again', () => {
    renderPanel()
    advance(9000)

    fireEvent.click(screen.getByRole('button', { name: 'Reset timer, Side plank' }))

    expect(screen.getByText('Ready')).toBeInTheDocument()
    expect(clock()).toHaveTextContent('1:05')
    expect(screen.getByRole('button', { name: 'Next segment, Side plank' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Side plank' }))
    expect(screen.getByText('Get ready')).toBeInTheDocument()
  })

  it('finishes, reports done and offers a restart', () => {
    const { onDone } = renderPanel()
    advance(70_000)

    expect(screen.getByText('Done')).toBeInTheDocument()
    expect(clock()).toHaveTextContent('0:00')
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Restart timer, Side plank' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next segment, Side plank' })).toBeDisabled()
  })

  it('offers the next item by name when there is one', () => {
    const onOpen = vi.fn()
    renderPanel({ nextItem: { name: 'Wall sit', onOpen } })

    fireEvent.click(screen.getByRole('button', { name: 'Next item, Wall sit' }))

    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('has no next-item control on the last timed item', () => {
    renderPanel()
    expect(screen.queryByRole('button', { name: /Next item/ })).not.toBeInTheDocument()
  })
})
