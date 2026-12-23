import { FEEDBACK_WIDGET_ATTR, captureFeedbackScreenshot } from '@/lib/ui'

// What a `<use>` or a `url(#…)` paint elsewhere can draw from: kept even when hidden.
const SVG_SOURCES = 'symbol, defs'

/**
 * The report screenshot, rendered without what the viewport crop would throw away. The library
 * clones and styles every node of the document before it crops, so a dense week (one chip per
 * event) cost seconds of capture before the dialog could open (#935). An absolutely positioned
 * element lies outside the flow, so dropping it moves nothing else, and an element that is not
 * displayed has no box at all (a dense week's chips each carry a hidden action cluster, more than
 * half the page's nodes); the library already leaves out any element carrying its widget
 * attribute, so these carry it for the length of the capture.
 */
export async function captureViewportScreenshot(): Promise<string> {
  const skipped = markUnseen()
  try {
    return await captureFeedbackScreenshot()
  } finally {
    for (const element of skipped) element.removeAttribute(FEEDBACK_WIDGET_ATTR)
  }
}

function markUnseen(): readonly Element[] {
  const marked: Element[] = []
  for (const element of document.body.querySelectorAll('*')) {
    if (element.hasAttribute(FEEDBACK_WIDGET_ATTR)) continue
    const style = getComputedStyle(element)
    if (isUndisplayed(element, style) || isOffscreenAbsolute(element, style)) {
      element.setAttribute(FEEDBACK_WIDGET_ATTR, '')
      marked.push(element)
    }
  }
  return marked
}

function isUndisplayed(element: Element, style: CSSStyleDeclaration): boolean {
  return (
    style.display === 'none' &&
    element.closest(SVG_SOURCES) === null &&
    element.querySelector(SVG_SOURCES) === null
  )
}

function isOffscreenAbsolute(element: Element, style: CSSStyleDeclaration): boolean {
  return style.position === 'absolute' && isOutsideViewport(element.getBoundingClientRect())
}

function isOutsideViewport(rect: DOMRect): boolean {
  return (
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.top >= window.innerHeight ||
    rect.left >= window.innerWidth
  )
}
