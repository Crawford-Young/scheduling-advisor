'use client'

import * as React from 'react'

/**
 * What Radix sends to the pressed element before a dialog closes for a press
 * outside it (`@radix-ui/react-dismissable-layer`, POINTER_DOWN_OUTSIDE). It does
 * not bubble, so it is caught on its way down.
 */
const OUTSIDE_PRESS_EVENT = 'dismissableLayer.pointerDownOutside'

function keepDialogOpen(event: Event): void {
  event.preventDefault()
}

/** A modal dialog turns presses off on the body while it is open. */
function isPageHeld(): boolean {
  return document.body.style.pointerEvents === 'none'
}

/** Sonner ignores a swipe while text is selected, and a dialog opens with its first field selected. */
function dropFieldSelection(): void {
  const field = document.activeElement
  if (!isPageHeld()) return
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return
  // Null for a field with no text selection, such as a number.
  if (field.selectionEnd !== null) field.setSelectionRange(field.selectionEnd, field.selectionEnd)
}

/** The focus stays in the dialog's field; moved here, the dialog would pull it back and select it. */
function keepFocus(event: Event): void {
  if (isPageHeld()) event.preventDefault()
}

function listen(layer: HTMLDivElement): () => void {
  const listeners = new AbortController()
  const { signal } = listeners
  layer.addEventListener(OUTSIDE_PRESS_EVENT, keepDialogOpen, { capture: true, signal })
  layer.addEventListener('pointerdown', dropFieldSelection, { signal })
  layer.addEventListener('mousedown', keepFocus, { signal })
  return () => listeners.abort()
}

interface NoticeLayerProps {
  /** The Toaster. */
  readonly children: React.ReactNode
}

/**
 * Lets a notice be pressed over an open modal dialog, and keeps that press from
 * closing the dialog and dropping what was typed in it. A modal dialog turns
 * presses off on the body, so each notice turns them back on for itself; the
 * layer has no box, so nothing else on the page is covered. A notice Sonner has
 * hidden in the stack stays unpressable: its own rule outranks a utility class.
 */
export function NoticeLayer({ children }: NoticeLayerProps): React.JSX.Element {
  return (
    <div ref={listen} className="contents [&_[data-sonner-toast]]:pointer-events-auto">
      {children}
    </div>
  )
}
