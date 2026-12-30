'use client'

import * as React from 'react'

/**
 * The library's `TimeInput` keeps a focused hour or minute segment's text when
 * its value changes, and reports that text on blur. Inside this wrapper a
 * focused segment shows the new value with what was typed in it done again, and
 * keeps its selection, so the next keys do what they would have done had the
 * value arrived before the segment took the focus.
 */

/** Hour fields count to this on a 12-hour clock, and are not zero-padded. */
const HALF_DAY_MAX = '12'
const SEGMENT_DIGITS = 2

function isSegment(element: unknown): element is HTMLInputElement {
  return element instanceof HTMLInputElement && element.getAttribute('role') === 'spinbutton'
}

function segmentText(segment: HTMLInputElement): string {
  const value = segment.getAttribute('aria-valuenow')!
  return segment.getAttribute('aria-valuemax') === HALF_DAY_MAX
    ? value
    : value.padStart(SEGMENT_DIGITS, '0')
}

/** A segment's selection, and how long its text is. */
interface Selected {
  readonly from: number
  readonly to: number
  readonly length: number
}

/** One change typed into a segment, from how it was selected before. */
interface Edit extends Selected {
  /** How many characters went before the selection, and after it. */
  readonly backward: number
  readonly forward: number
  /** What was put there. */
  readonly data: string
}

/** The caret after a change, on the text it was made on and on the one it is done again on. */
interface Cursor {
  readonly was: number
  readonly now: number
}

/**
 * Where a selection in one text is in a text of `next` characters. A caret left
 * by the last change is where that change left it here; either end stays an end.
 */
function placeIn({ from, to, length }: Selected, next: number, cursor?: Cursor): [number, number] {
  if (cursor !== undefined && from === cursor.was && to === cursor.was) {
    return [cursor.now, cursor.now]
  }
  const place = (at: number): number => (at === length ? next : Math.min(at, next))
  return [place(from), place(to)]
}

interface Redone {
  readonly text: string
  /** The changes as made on the new text, for a value arriving after this one. */
  readonly edits: Edit[]
  readonly cursor: Cursor | undefined
}

/** Does the changes again, on another value's text. */
function redo(value: string, changes: readonly Edit[]): Redone {
  let text = value
  let cursor: Cursor | undefined
  const edits = changes.map((edit): Edit => {
    const [from, to] = placeIn(edit, text.length, cursor)
    const start = Math.max(0, from - edit.backward)
    const end = Math.min(text.length, to + edit.forward)
    const length = text.length
    text = text.slice(0, start) + edit.data + text.slice(end)
    const was = Math.max(0, edit.from - edit.backward)
    cursor = { was: was + edit.data.length, now: start + edit.data.length }
    return { from, to, length, backward: from - start, forward: end - to, data: edit.data }
  })
  return { text, edits, cursor }
}

/** The change just made to a segment's text. */
function editFrom(before: Selected, input: HTMLInputElement): Edit {
  const caret = input.selectionStart!
  const from = Math.min(before.from, caret)
  const to = before.length - (input.value.length - caret)
  return {
    ...before,
    backward: before.from - from,
    forward: to - before.to,
    data: input.value.slice(from, caret),
  }
}

/**
 * A Backspace at the start of the text, or a Delete at its end. It changes
 * nothing here, so no `input` follows, but it may in a longer value's text.
 */
function emptyDelete({ key, target }: React.KeyboardEvent): Edit | null {
  const { selectionStart, selectionEnd, value } = target as HTMLInputElement
  const { length } = value
  const backward = key === 'Backspace' && selectionEnd === 0 ? 1 : 0
  const forward = key === 'Delete' && selectionStart === length ? 1 : 0
  if (backward + forward === 0) return null
  return { from: selectionStart!, to: selectionEnd!, length, backward, forward, data: '' }
}

/** Shows `text`, with the selection where it was. */
function show(input: HTMLInputElement, text: string, cursor?: Cursor): void {
  const { selectionStart, selectionEnd, selectionDirection, value: old } = input
  const selected = { from: selectionStart!, to: selectionEnd!, length: old.length }
  const [start, end] = placeIn(selected, text.length, cursor)
  const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  value.set!.call(input, text)
  // As typing does, so the field's own state takes it.
  input.dispatchEvent(new Event('input', { bubbles: true }))
  // After React has written the field's state back, which moves the caret.
  queueMicrotask(() => input.setSelectionRange(start, end, selectionDirection!))
}

interface TimeSegmentsHandlers {
  readonly onInput: (event: React.FormEvent) => void
  readonly onBlur: () => void
  readonly onKeyDown: (event: React.KeyboardEvent) => void
}

interface TimeSegmentsState {
  /** For the element around the time fields, which has to see their events. */
  readonly ref: React.RefCallback<HTMLDivElement>
  readonly handlers: TimeSegmentsHandlers
  /** Whether digits were typed in the segment reporting now. */
  readonly typed: () => boolean
}

/** What was typed in the focused segment since it last reported. */
interface Typing {
  /** The value's text the changes are on. */
  readonly base: string
  readonly edits: Edit[]
}

export function useTimeSegments(): TimeSegmentsState {
  const elementRef = React.useRef<HTMLDivElement | null>(null)
  const typingRef = React.useRef<Typing | null>(null)
  const beforeRef = React.useRef<Selected | null>(null)

  // A callback: a per-day row's time fields come and go with "All day".
  const ref = React.useCallback((element: HTMLDivElement) => {
    function note({ target }: Event): void {
      const input = target as HTMLInputElement
      const { selectionStart, selectionEnd, value } = input
      beforeRef.current = { from: selectionStart!, to: selectionEnd!, length: value.length }
    }
    elementRef.current = element
    // React's `onBeforeInput` is not this event.
    element.addEventListener('beforeinput', note)
    return () => {
      element.removeEventListener('beforeinput', note)
      elementRef.current = null
    }
  }, [])

  React.useLayoutEffect(() => {
    const segment = document.activeElement
    if (!isSegment(segment) || !elementRef.current?.contains(segment)) return
    // A change that was announced and never made is not the one `show` sends.
    beforeRef.current = null
    const value = segmentText(segment)
    const typing = typingRef.current
    if (typing === null) {
      if (segment.value !== value) show(segment, value)
    } else if (typing.base !== value) {
      const { text, edits, cursor } = redo(value, typing.edits)
      typingRef.current = { base: value, edits }
      show(segment, text, cursor)
    }
  })

  function forget(): void {
    typingRef.current = null
  }

  function record(input: HTMLInputElement, edit: Edit): void {
    typingRef.current ??= { base: segmentText(input), edits: [] }
    typingRef.current.edits.push(edit)
  }

  // These run after the segment's own handlers, which report its text.
  const handlers: TimeSegmentsHandlers = {
    // The segments are the only inputs inside.
    onInput: ({ target }) => {
      const before = beforeRef.current
      beforeRef.current = null
      const input = target as HTMLInputElement
      // `show` sends no `beforeinput`; a change a person makes does.
      if (before === null) return
      record(input, editFrom(before, input))
    },
    onBlur: forget,
    onKeyDown: (event) => {
      if (event.key === 'Enter') forget()
      // Before anything is typed, such a key does nothing in a longer text either.
      if (typingRef.current === null || !isSegment(event.target)) return
      const edit = emptyDelete(event)
      if (edit !== null) record(event.target, edit)
    },
  }

  return { ref, handlers, typed: () => typingRef.current !== null }
}

export function TimeSegments({ children }: React.PropsWithChildren): React.JSX.Element {
  const { ref, handlers } = useTimeSegments()
  return (
    <div ref={ref} className="contents" {...handlers}>
      {children}
    </div>
  )
}
