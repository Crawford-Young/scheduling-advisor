'use client'

import * as React from 'react'

/**
 * The library's `TimeInput` keeps a focused hour or minute segment's text when
 * its value changes, and reports that text on blur. Inside this wrapper a
 * focused segment nothing was typed in shows the new value instead, so blurring
 * it reports that one. Typed digits stay until the field has reported them.
 */

/** Hour fields count to this on a 12-hour clock, and are not zero-padded. */
const HALF_DAY_MAX = '12'
const SEGMENT_DIGITS = 2

function isSegment(element: unknown): element is HTMLInputElement {
  return element instanceof HTMLInputElement && element.getAttribute('role') === 'spinbutton'
}

function segmentText(segment: HTMLInputElement): string {
  const value = segment.getAttribute('aria-valuenow') ?? ''
  return segment.getAttribute('aria-valuemax') === HALF_DAY_MAX
    ? value
    : value.padStart(SEGMENT_DIGITS, '0')
}

/** Sets an input's text as typing does, so the field's own state takes it. */
function enterText(input: HTMLInputElement, text: string): void {
  const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  value.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

interface TimeSegmentsHandlers {
  readonly onInput: (event: React.FormEvent) => void
  readonly onBlur: () => void
  readonly onKeyDown: (event: React.KeyboardEvent) => void
}

interface TimeSegmentsState {
  /** For the element around the time fields, which has to see their events. */
  readonly ref: React.RefObject<HTMLDivElement | null>
  readonly handlers: TimeSegmentsHandlers
  /** Whether digits were typed in the segment reporting now. */
  readonly typed: () => boolean
}

export function useTimeSegments(): TimeSegmentsState {
  const ref = React.useRef<HTMLDivElement>(null)
  const typedRef = React.useRef(false)

  React.useLayoutEffect(() => {
    const segment = document.activeElement
    if (typedRef.current || !isSegment(segment) || !ref.current!.contains(segment)) return
    const text = segmentText(segment)
    if (segment.value === text) return
    enterText(segment, text)
    typedRef.current = false
  })

  // These run after the segment's own handlers, which report its text.
  const handlers: TimeSegmentsHandlers = {
    onInput: (event) => {
      if (isSegment(event.target)) typedRef.current = true
    },
    onBlur: () => {
      typedRef.current = false
    },
    onKeyDown: (event) => {
      if (event.key === 'Enter') typedRef.current = false
    },
  }

  return { ref, handlers, typed: () => typedRef.current }
}

export function TimeSegments({ children }: React.PropsWithChildren): React.JSX.Element {
  const { ref, handlers } = useTimeSegments()
  return (
    <div ref={ref} className="contents" {...handlers}>
      {children}
    </div>
  )
}
